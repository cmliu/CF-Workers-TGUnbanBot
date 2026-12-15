// Telegram Bot Token
let BOT_TOKEN;
// 群组ID(原始配置串,保留作日志/兼容别名;权威数据源为下方 GROUP_ID_SET)
let GROUP_ID;
// 多主群 chatId 字符串数组(权威数据源):由 GROUP_ID 按英文逗号拆分、trim、去空、Set 去重保序得到。
// 数组内所有主群完全对等处理;解析后为空集合 → 启动即拒(与缺失 GROUP_ID 报错一致)。
let GROUP_ID_SET = [];
// 机器人用户名缓存
let BOT_USERNAME = null;
let BOT_ID = null;
let TG_API_ID = '2040', TG_API_HASH = 'b18441a1ff607e10a989891a5462e627';

// ========================================================
// 隐藏 /ad 举报投票功能
// ========================================================
// 概要:
// - 任一主群(GROUP_ID_SET 内)管理员回复消息(或带参数)发送 /ad,发起一次隐藏的举报投票。
//   /ad 动作只在其发起的主群内生效/展示,不跨群广播。
// - 回复场景:把被举报内容发给 Workers AI(模型列表由 AD_AI_MODEL 配置,默认按序容灾:
//   gemma-4-26b-a4b-it → gpt-oss-20b;env.AD_AI_MODEL 以英文逗号分隔/JSON 数组可整体替换,
//   仅当某模型"超时或抛异常"[基础设施失败]时切换下一个;unrecognized[有响应但拒答/无法识别]不切换,立即落定),
//   由 AI 按群规判断威胁评级(level 权威 + score 0~100 档内校准),评级决定本次投票的生效阈值:
//     🔴S 极危 = 2 票  🟠A 高危 = 3 票  🟡B 危险 = 4 票  🟢C 可疑 = 5 票  🔵D 低危 = 6 票  ⚪E 无害 = 8 票
//   AI 同时给出简短理由说明,以 spoiler 折叠形式展示在投票消息「评级理由:」行(默认模糊遮挡,点击展开),仍同步记录 Workers 日志。
//   reason 强制要求模型用简体中文输出并直接给结论(禁止英文句子/思维链口吻,即使被举报内容是外语);
//   AI 响应耗时(latencyMs)只统计"实际产出该次结果的那次模型尝试"(超时/异常的尝试不计入),随投票 state 展示,
//   在「威胁评级:」行追加显示"· 耗时 N ms";实际产出评级的模型 ID 存 aiModel,投票消息在「评级理由:」行之后
//   以「评级模型:」行展示其短名(如 gemma-4-26b-a4b-it;仅 AI 有响应路径携带,旧 KV 状态无此字段不显示)。
// - 直接 /ad <tgid>(无回复内容)/ 无文字内容 / AI 基础设施失败(未绑定/超时/异常)→ 回退 🟢C 可疑(5 票)。
// - AI 有响应但无法识别/拒绝答复(空响应、格式不对、可能触发安全策略拒答)→ 按 🟡B 危险(4 票)处理。
// - 群规由 AD_GROUP_RULES 变量规定(env 可覆盖),默认"禁止讨论涉及涉政、NSFW、引战、嘲讽引战、广告推销、邪教"。
// - 投票状态持久化到 env.KV: key = ad_vote:<vote_token>, TTL 7 天。
// - 结束时调用 editMessageText 移除按钮,若赞成胜出则触发封禁(写入 KV 黑名单 + 群内禁言)。
// - /ad 不出现在 setMyCommands 命令菜单中(保持隐藏)。
// - 非管理员(含普通用户)触发 /ad:助推者/白名单直接发起投票;普通用户回复消息 + /ad 时先发占位
//   "AI 正在评级",评级 S/A/B(极危/高危/危险)把占位编辑为投票,AI 拒答/无法识别(unrecognized)
//   沿用既有语义按 🟡B 弹投票,明确 C/D/E 或 AI 基础设施失败(null)把占位编辑为"未触发投票"收尾,均不发权限提示。
// - 主群内 /ad 命令消息发送后即被删除(隐藏命令痕迹);需要 await AI 的场景均先发占位消息再编辑落定,
//   避免"等待 AI 期间群内无任何回应"的失效观感;纯 /ad <tgid> 无内容直接 C 级投票时不发占位。
// ========================================================

// 回退阈值:AI 不可用 / 直接传 tgid / 无文字内容时使用(默认 C 可疑 5 票,与评级表 C 档 5 票对齐)
let AD_VOTE_THRESHOLD = 5;
// 群规文本:发给 AI 判断威胁等级的依据,env.AD_GROUP_RULES 可覆盖
let AD_GROUP_RULES = '禁止讨论涉及涉政、NSFW、引战、嘲讽引战、广告推销、邪教';
const AD_VOTE_TTL_SECONDS = 7 * 24 * 60 * 60;
const AD_VOTE_DURATION_HOURS = 1; // 仅用于显示截止时间,非强制过期
const AD_VOTE_BUTTON_PREFIX = 'adv:'; // callback_data 前缀
// 反对票阈值基数:反对阈值 = 10 - 赞成阈值
const AD_VOTE_MAX_VOTES = 10;

// ---- AI 威胁评级配置(env 均可覆盖) ----
// 模型列表(数组,按序容灾):env.AD_AI_MODEL 可整体替换——支持英文逗号分隔多模型 / JSON 字符串数组 / 单个模型名;
// 解析后为空(未配置/全空串) → 回退内置默认列表 AD_AI_DEFAULT_MODELS。顺序即用户配置顺序。
// 调用按数组顺序逐个尝试:仅当某模型"超时或抛异常"(基础设施失败)时切换下一个;unrecognized(有响应但
// 空文本/无法解析/拒答/道德围墙)不切换,立即按既有语义落定(拒答本身即评级结论)。
// 内置默认(顺序为用户指定,保持不动):gemma-4-26b-a4b-it 最先;gpt-oss-20b 实测延迟约 2s、稳定性好放最后兜底;
// 原首位的 glm-4.7-flash 在部分账号/区域持续超时(>12s 无响应),2026-09-08 已从默认列表移除。
const AD_AI_DEFAULT_MODELS = [
	'@cf/google/gemma-4-26b-a4b-it',
	'@cf/openai/gpt-oss-20b'
];
let AD_AI_MODELS = AD_AI_DEFAULT_MODELS.slice(); // 实际生效的模型列表:fetch 阶段按 env.AD_AI_MODEL 整体替换;未覆盖时=内置默认
let AD_AI_TIMEOUT_MS = 12000; // 单次调用超时(每个模型的单次尝试独立计时),超时/异常切换下一个;全部失败回退 C 可疑(两次最坏 ~24s 接近 Worker 30s 墙钟上限,残余风险见头注)

// 解析 env.AD_AI_MODEL 为"本次要用的模型数组"(纯逻辑,便于 QA 直接测):
// - 输入先 String()+trim;空 → 回退内置默认;
// - 先尝试 JSON.parse:若结果是字符串数组 → 用之(允许 env 配 JSON 数组);
// - 否则按英文逗号 , split → 逐项 trim → 过滤空串;
// - 解析后仍为空 → 回退内置默认。顺序即用户配置顺序。
function resolveAdAiModels(envValue) {
	const raw = String(envValue == null ? '' : envValue).trim();
	if (!raw) return AD_AI_DEFAULT_MODELS.slice();
	let candidates = null;
	try {
		const parsed = JSON.parse(raw);
		if (Array.isArray(parsed)) candidates = parsed;
	} catch (_) {
		candidates = null; // 非 JSON(普通逗号分隔串 / 单个模型名)→ 走 split 分支
	}
	const list = Array.isArray(candidates) ? candidates : raw.split(',');
	const models = list
		.map((item) => String(item).trim())
		.filter((item) => item.length > 0);
	return models.length > 0 ? models : AD_AI_DEFAULT_MODELS.slice();
}
const AD_AI_MAX_CONTENT_CHARS = 500; // 发送给 AI 的被举报内容最大长度
const AD_AI_MAX_QUOTE_CONTEXT_CHARS = 300; // 回复引用语境(被举报消息自身 reply_to_message 引用的他人消息文本)最大长度(2026-09-08)
// 评级表(6 档,AI 威胁评级的权威数据源;key=level 大写字母,score 0~100 越高越危险):
// - minScore/maxScore 定义分数区间;AI 判定采用"level 权威 + score 档内校准":level 定档,
//   score 只 clamp 到所选档的 [minScore,maxScore] 区间内,不允许越档。
// - votes=本次投票生效的赞成票阈值;反对票阈值恒 = AD_VOTE_MAX_VOTES(10) − votes。
// - allowUserVote:普通用户举报通道是否弹投票——true(S/A/B)弹票;false(C/D/E)静默无害收尾。
// - 语义:S 极危=诈骗/硬核NSFW/涉政/邪教/人肉威胁等恶性且明确;A 高危=恶意骚扰/广告+辱骂叠加/软色情;
//   B 危险=广告推销/引战/嘲讽引战(情节一般);C 可疑=疑似擦边/疑似广告,证据不足;
//   D 低危=语气不佳/轻微不适,不构成违规;E 无害=未违反群规。
const AD_THREAT_RATINGS = {
	S: { level: 'S', emoji: '🔴', label: '🔴 S 极危', minScore: 91, maxScore: 100, votes: 2, allowUserVote: true },
	A: { level: 'A', emoji: '🟠', label: '🟠 A 高危', minScore: 76, maxScore: 90, votes: 3, allowUserVote: true },
	B: { level: 'B', emoji: '🟡', label: '🟡 B 危险', minScore: 61, maxScore: 75, votes: 4, allowUserVote: true },
	C: { level: 'C', emoji: '🟢', label: '🟢 C 可疑', minScore: 41, maxScore: 60, votes: 5, allowUserVote: false },
	D: { level: 'D', emoji: '🔵', label: '🔵 D 低危', minScore: 21, maxScore: 40, votes: 6, allowUserVote: false },
	E: { level: 'E', emoji: '⚪', label: '⚪ E 无害', minScore: 0, maxScore: 20, votes: 8, allowUserVote: false }
};

// 普通用户通道是否允许该评级弹投票(评级决策 helper,供 handleAdCommand 判定):
// - 优先采用评级对象上已携带的 allowUserVote(兼容未来档对象自描述);
// - 仅拿到 level 字符串 / 对象未带该字段时,查 AD_THREAT_RATINGS[level]?.allowUserVote;
// - 未知 level → fail-closed 返回 false(不弹投票)。
function ratingAllowsUserVote(levelOrThreat) {
	if (!levelOrThreat) return false;
	const direct = typeof levelOrThreat === 'object' ? levelOrThreat.allowUserVote : undefined;
	if (typeof direct === 'boolean') return direct;
	const level = typeof levelOrThreat === 'string' ? levelOrThreat : levelOrThreat.level;
	return AD_THREAT_RATINGS[level]?.allowUserVote ?? false;
}

// 黑名单实例级内存缓存:短 TTL 降低 KV 读频率,避免逼近 KV 免费档读取上限
const BLACKLIST_CACHE_TTL_MS = 5000; // 5 秒,写入后跨实例最长延迟
let blacklistCache = { data: null, fetchedAt: 0 };

// ========================================================
// 群内通知消息自动删除(D1 待删队列 + 每 3 分钟 cron 清扫)
// ========================================================
// 概要:群内 /ban、/spam 的操作结果通知发出后,登记到 D1 待删队列,由每 3 分钟一轮的 cron 清扫删除;
// 3 分钟延迟为"发出后最早删除时间",实际删除发生在到期后的下一轮清扫(3~6 分钟内删除)。
const NOTICE_AUTO_DELETE_DELAY_MS = 3 * 60 * 1000; // 群内 /ban、/spam 操作结果通知发出后自动删除延迟(3 分钟)
const NOTICE_SWEEP_MAX_BATCH = 20; // 单轮清扫最多处理条数(防单次 cron 超预算,剩余下轮继续)

// ========================================================
// D1 数据库层(数据访问 + KV→D1 自动迁移)
// [DB-LAYER-START] 边界标记,QA 切片依赖,勿改动此行
// ========================================================
// 说明:
// - 绑定 D1(env.DB)后黑名单/白名单/用户记录优先走数据库;未绑定自动回退旧 KV 逻辑(向下兼容)。
// - 首个请求惰性建表 + 检测 KV 是否还有未导入数据,有则自动导入一次(幂等,并发安全)。
// - users 表以 tgid 为唯一标识,记录所有收到消息的用户:资料快照 / 最后对话时间 /
//   活跃群组数组(元素 {id, status},status 三态:健康/禁言/封禁) / 黑名单状态与原因时间 /
//   举报资格(/add_ad_admin) / 消息计数。
// - ad_vote:<token> 投票状态仍存 KV:利用 TTL 自动过期,D1 无 TTL 需额外清理逻辑。

// 建表 SQL:幂等 CREATE TABLE IF NOT EXISTS,首次请求执行。
const DB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  tgid TEXT PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  is_bot INTEGER NOT NULL DEFAULT 0,
  is_blacklisted INTEGER NOT NULL DEFAULT 0,
  ban_reason TEXT NOT NULL DEFAULT '',
  banned_at INTEGER NOT NULL DEFAULT 0,
  banned_by TEXT NOT NULL DEFAULT '',
  can_report INTEGER NOT NULL DEFAULT 0,
  is_gky_blacklisted INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER NOT NULL DEFAULT 0,
  active_group_ids TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL DEFAULT 0,
  last_unban_at INTEGER NOT NULL DEFAULT 0,
  unbanned_by TEXT NOT NULL DEFAULT '',
  last_self_unban_at INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_message_deletions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  delete_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_del_due ON pending_message_deletions(delete_at);
`;
// schema_meta 中 KV 导入完成标记 key
const DB_KV_IMPORT_KEY = 'kv_imported_v1';
// 迁移锁租约:持锁实例崩溃/被回收时,锁超龄后由其他实例清除并重新抢锁,避免迁移永久停滞
const DB_MIGRATE_LOCK_TTL_SECONDS = 120;
// 迁移等待上限:未持锁实例轮询等待迁移者完成的最长时间(ms)
const DB_MIGRATE_WAIT_MS = 2000;
// KV 导入黑名单时缺失的时间字段默认值:0 表示"未知",避免 NULL 造成数据错误
const DB_DEFAULT_UNKNOWN_TIME = 0;
// 黑名单原因映射:source → ban_reason(/ad=群众举报,/spam 与 /ban=管理员封禁,细分来源便于追溯)
// 注意:此处保留命令名(/ban /spam)是为了数据层语义精细化(便于审计追溯与未来按来源统计);
// 实际在公开消息(/check 等主群回复)展示时,会通过正则把命令后缀剥掉,避免普通成员误以为是
// 命令提示并误点导致误导 bot;因此 DB 中存储的 '管理员封禁(/ban)' 落到 UI 是 '管理员封禁'。
// /ad 原因展示 "群众举报"(2026-09-04 用户反馈):单写 "举报" 主语不明,管理员看到以为要自己去操作。
const DB_BAN_REASON_MAP = {
	ad: '群众举报',
	spam: '管理员封禁(/spam)',
	ban: '管理员封禁(/ban)'
};

// 用户在群组内的健康状态(active_group_ids 数组元素 status 字段取值):
// 管理员=群主/管理员(可发言,豁免黑名单), 健康=普通正常成员(可发言),
// 禁言=被 restrictChatMember 禁发消息, 封禁=被 banChatMember 踢出群组(含被踢后尚未重新加入)。
// NOT_IN_CHAT 为 /check 群内现状展示专用的"未在该群"态:不写入 DB(不在 active_group_ids 允许值内),
// 仅由 getChatMember 实时结果(left / 接口 400)推导,故 normalizeGroupStatus 不承认该值。
const GROUP_MEMBER_STATUS = {
	ADMIN: '管理员',
	HEALTHY: '健康',
	MUTED: '禁言',
	BANNED: '封禁',
	WHITELISTED: '白名单',
	NOT_IN_CHAT: '未在该群'
};

// 群组管理员判定钩子(黑名单豁免 / 管理员状态标记用):
// DB 层不直接调用 Telegram API(保持 QA 沙箱可测),由业务层在模块加载时注入真实检查器。
// 未注入(null)时一律按"非管理员"处理:QA 沙箱与纯 DB 层场景行为稳定。
let groupAdminChecker = null;
function setGroupAdminChecker(fn) {
	groupAdminChecker = typeof fn === 'function' ? fn : null;
}
// 同步判断某 tgid 是否为任一主群(GROUP_ID_SET)的管理员(钩子未注入时恒 false,不抛错)
async function isGroupAdmin(tgid) {
	if (!groupAdminChecker) return false;
	try {
		return Boolean(await groupAdminChecker(tgid));
	} catch (error) {
		console.error('[DB] 管理员判定钩子调用失败(按非管理员处理):', error.message);
		return false;
	}
}

// 归一化群组状态:仅接受 管理员/健康/禁言/封禁/白名单,其余一律回退 健康(未知状态按正常处理,不误标)。
function normalizeGroupStatus(status) {
	if (status === GROUP_MEMBER_STATUS.ADMIN
		|| status === GROUP_MEMBER_STATUS.MUTED
		|| status === GROUP_MEMBER_STATUS.BANNED
		|| status === GROUP_MEMBER_STATUS.WHITELISTED) {
		return status;
	}
	return GROUP_MEMBER_STATUS.HEALTHY;
}

// 解析 active_group_ids 字段(JSON 字符串)→ 规范化数组 [{ id, status, joinedAt, speakCount }]:
// - 旧格式(纯字符串数组 ["-1001", ...])→ 元素转 { id, status: '健康', joinedAt: 0, speakCount: 0 }
//   (历史数据无状态/时间/计数,默认健康+未知+零次发言);
// - 新格式({ id, status, joinedAt, speakCount })→ 校验 status,非法值回退健康;
//   joinedAt 为"最近一次入群时间戳(秒级)",缺失 / 非数字 / 负数 / 非整数 → 归一化为 0(未知);
//   speakCount 为"该用户在该群的发言次数(非负整数)",缺失 / 非法 / 负数 / 小数 / 字符串 → 归一化为 0;
// - 非法 JSON / 非数组 / 元素结构异常 → 返回空数组(上层重建,不抛错)。
// ⚠️ 不变量:本函数是 active_group_ids 的唯一解析入口,凡"读数组 → 改部分字段 → 整数组写回"的路径
//    (dbSetUserGroupStatus / dbBackfillUserGroupJoinedAt / recordUserActivity)都复用本函数结果,
//    因此新增字段必须在此保留,否则写回时会把该字段清零(speakCount 即依赖此不变量)。
function parseActiveGroups(rawStr) {
	if (!rawStr) return [];
	let parsed;
	try {
		parsed = JSON.parse(rawStr);
	} catch (error) {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const groups = [];
	for (const item of parsed) {
		if (typeof item === 'string') {
			const id = item.trim();
			if (id === '') continue;
			groups.push({ id, status: GROUP_MEMBER_STATUS.HEALTHY, joinedAt: 0, speakCount: 0 });
		} else if (item && typeof item === 'object' && (typeof item.id === 'string' || typeof item.id === 'number')) {
			const id = String(item.id);
			if (id === '') continue;
			// joinedAt 归一化:仅正整数保留,其余(缺失/字符串/负数/小数/NaN/Infinity/0)一律 0
			const rawJoinedAt = item.joinedAt;
			const joinedAt = Number.isInteger(rawJoinedAt) && rawJoinedAt > 0 ? rawJoinedAt : 0;
			// speakCount 归一化:仅非负整数保留,其余(缺失/字符串/负数/小数/NaN/Infinity)一律 0
			const rawSpeakCount = item.speakCount;
			const speakCount = Number.isInteger(rawSpeakCount) && rawSpeakCount > 0 ? rawSpeakCount : 0;
			groups.push({ id, status: normalizeGroupStatus(item.status), joinedAt, speakCount });
		}
	}
	return groups;
}

// Telegram getChatMember.status → 群内状态映射:
// - kicked(被踢出/封禁)→ 封禁;
// - restricted 且 can_send_messages === false(被禁言)→ 禁言;
// - administrator / creator(群主/管理员)→ 管理员;
// - 其余(member/left/restricted 可发言/未知)→ 健康。
// can_send_messages 为 getChatMember 返回的直挂属性;kicked/left 等状态该字段为 undefined,不误判。
function mapTgStatusToGroupStatus(status, canSendMessages) {
	if (status === 'kicked') return GROUP_MEMBER_STATUS.BANNED;
	if (status === 'restricted' && canSendMessages === false) return GROUP_MEMBER_STATUS.MUTED;
	if (status === 'administrator' || status === 'creator') return GROUP_MEMBER_STATUS.ADMIN;
	return GROUP_MEMBER_STATUS.HEALTHY;
}

// /check 群内现状展示:状态 → 图标 + 专业表述(2026-09-23 新增)。
// 与 GROUP_MEMBER_STATUS 五态一一对应,并额外支持"未在该群"(非五态,不写入 DB,仅用于 /check 实时展示):
//   管理员/健康 → 可正常发言;禁言 → 被限制发言权限;封禁 → 已被踢出该群;
//   白名单   → 本群黑名单豁免;未在该群 → getChatMember 判定非群成员(left 或接口 400)。
// 语义说明(用户口径"怎么描述专业你就怎么来"):
//   - "健康"面向管理员可读性弱,展示为「正常」并补一句"账号在本群无异常限制";
//   - "封禁"严格表述为"已被移出该群"(Telegram banChatMember 即踢出+禁止再加入),不用"账号被封";
//   - "未在该群"覆盖三种成因:主动退群(left)、从未加入(400)、被踢且未重新加入(400);
//     不臆断成因,统一按"当前不在该群成员列表中"表述,避免误标为封禁。
// 返回 { icon, label, desc, detailLines }:desc 为纯中文描述(不含树形前缀),由调用方统一挂 " └ " 树形行;
// detailLines(2026-11-25 新增)为附带明细行的 HTML 片段数组(同样不含树形前缀),由调用方插在 desc 之后。
// ⚠️ 不变量:所有分支都必须返回 detailLines(非禁言态恒为空数组),调用方据此展开,避免 undefined 展开报错。
function describeCurrentChatStatus(chatStatus, muteInfo) {
	switch (chatStatus) {
		case GROUP_MEMBER_STATUS.ADMIN:
			return { icon: '👑', label: '管理员', desc: '本群管理成员，不受联网黑名单限制', detailLines: [] };
		case GROUP_MEMBER_STATUS.MUTED: {
			// 2026-11-25 修订(用户定版):禁言态细分「永久 / 临时」直接承载在状态行 label 上,
			// 不再单独输出"禁言类型"行;只有临时禁言才追加"解禁时间"明细行。
			// 语义依据:Bot API ChatMemberRestricted.until_date 为「限制解除时间」,
			//   **0 或缺失 = 永久限制**(Telegram 官方语义,不是"未知");且该字段只在 restricted 态出现,
			//   故只在 MUTED 分支读取,避免其它态(administrator/kicked 等)的脏字段误判为临时禁言。
			// 四分支(label 决定 + detailLines):
			//   1) 未传 muteInfo(即拼装层取「💾本地记录」label 的那次单参调用)→ label 恒为「禁言」、
			//      无任何细分行。原因:DB 本地记录行复用本函数取 label,本地记录没有 until_date 概念,
			//      若此时给"永久/临时"会被误读为实时判断(红线:该行文案逐字不变);
			//   2) untilDate 非正数 / 非有限(0、缺失、非法值)→ label「永久禁言」,按需求不展示解禁时间,
			//      detailLines 为空(desc 即首条明细);
			//   3) untilDate > now → label「临时禁言」+ detailLines 一行「⏰解禁时间: …（还剩X）」;
			//   4) untilDate <= now(已到期但接口仍报受限)→ label 同「临时禁言」,该行给
			//      "已过解禁时间，仍受限制",不谎报"还剩"。
			// 为什么 detailLines 只在禁言态产出:其余状态没有"受限到期"概念,多出行会污染既有输出。
			let label = '禁言';
			const detailLines = [];
			if (muteInfo && typeof muteInfo === 'object') {
				const untilDate = Number.isFinite(muteInfo.untilDate) ? Math.floor(muteInfo.untilDate) : 0;
				const nowSec = Number.isFinite(muteInfo.nowSec) ? muteInfo.nowSec : Math.floor(Date.now() / 1000);
				if (untilDate <= 0) {
					label = '永久禁言';
				} else {
					label = '临时禁言';
					const untilText = formatTimestamp(untilDate).slice(0, 16);
					if (untilDate <= nowSec) {
						detailLines.push(`⏰<b>解禁时间</b>: ${untilText}（已过解禁时间，仍受限制）`);
					} else {
						detailLines.push(`⏰<b>解禁时间</b>: ${untilText}（还剩${formatRemainingTime(untilDate, nowSec)}）`);
					}
				}
			}
			return { icon: '🔇', label, desc: '已被限制发言权限（可查看消息，无法发言）', detailLines };
		}
		case GROUP_MEMBER_STATUS.BANNED:
			return { icon: '🚫', label: '封禁', desc: '已被移出本群并禁止重新加入', detailLines: [] };
		case GROUP_MEMBER_STATUS.WHITELISTED:
			return { icon: '✅', label: '白名单', desc: '本群黑名单豁免成员', detailLines: [] };
		case GROUP_MEMBER_STATUS.NOT_IN_CHAT:
			return { icon: '➖', label: '未在该群', desc: '当前不在本群成员列表中', detailLines: [] };
		case GROUP_MEMBER_STATUS.HEALTHY:
		default:
			return { icon: '✅', label: '正常', desc: '账号在本群无异常限制，可正常发言', detailLines: [] };
	}
}

// 标记用户在某群组的状态(写入 active_group_ids 数组元素的 status):
// - 用户不存在时自动建档(仅写 tgid + active_group_ids + created_at,不触碰其他列);
// - 非法状态值回退"健康";读不到数组(非法 JSON 等)时按空数组重建;
// - 第 5 参 joinedAt(可选,秒级入群时间戳)语义:仅当为正数时更新已有元素的 joinedAt,
//   否则保持原值不动(严禁清零既有入群时间);新建元素缺省 0(未知);不传(undefined)视为"不更新";
// - 成功返回 true,失败返回 false(不抛错,不阻塞上层业务)。
async function dbSetUserGroupStatus(env, tgid, chatId, status, joinedAt) {
	if (!hasDb(env)) return false;
	const tgidStr = String(tgid);
	const chatIdStr = String(chatId);
	const normalizedStatus = normalizeGroupStatus(status);
	const hasJoinedAt = Number.isFinite(joinedAt) && joinedAt > 0;
	const now = Math.floor(Date.now() / 1000);
	try {
		let groups = [];
		try {
			const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(tgidStr).first();
			if (row?.active_group_ids) {
				groups = parseActiveGroups(row.active_group_ids);
			}
		} catch (readErr) {
			console.error('[DB] 读取活跃群组失败:', readErr.message);
		}
		const existing = groups.find((g) => g.id === chatIdStr);
		if (existing) {
			existing.status = normalizedStatus;
			// 仅在显式传入有效 joinedAt 时更新,避免把既有入群时间误清零
			if (hasJoinedAt) existing.joinedAt = Math.floor(joinedAt);
			// speakCount 原样保留(由 parseActiveGroups 归一化带回,本函数不改计数)
		} else {
			// 新建元素:joinedAt 缺省 0(未知);speakCount 从 0 起算(本函数只改状态,不产生发言)
			groups.push({ id: chatIdStr, status: normalizedStatus, joinedAt: hasJoinedAt ? Math.floor(joinedAt) : 0, speakCount: 0 });
		}
		await env.DB.prepare(
			`INSERT INTO users (tgid, active_group_ids, created_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(tgid) DO UPDATE SET active_group_ids = excluded.active_group_ids`
		).bind(tgidStr, JSON.stringify(groups), now).run();
		return true;
	} catch (error) {
		console.error('[DB] 标记群组状态失败:', error.message);
		return false;
	}
}

// 读取用户在某群组的状态;用户不存在或未记录该群 → 返回 null(上层区分"未记录"与"健康")。
async function dbGetUserGroupStatus(env, tgid, chatId) {
	if (!hasDb(env)) return null;
	try {
		const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(String(tgid)).first();
		if (!row?.active_group_ids) return null;
		const groups = parseActiveGroups(row.active_group_ids);
		const found = groups.find((g) => g.id === String(chatId));
		return found ? found.status : null;
	} catch (error) {
		console.error('[DB] 读取群组状态失败:', error.message);
		return null;
	}
}

// 读取用户在某群组的"最近一次入群时间戳"(秒级,active_group_ids 元素的 joinedAt)。
// 只读入口:!hasDb / 用户不存在 / 无该群记录 / 字段异常(缺失/非正整数) → 一律返回 0(未知),不抛错。
async function dbGetUserGroupJoinedAt(env, tgid, chatId) {
	if (!hasDb(env)) return 0;
	try {
		const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(String(tgid)).first();
		if (!row?.active_group_ids) return 0;
		const groups = parseActiveGroups(row.active_group_ids);
		const found = groups.find((g) => g.id === String(chatId));
		return found && Number.isInteger(found.joinedAt) && found.joinedAt > 0 ? found.joinedAt : 0;
	} catch (error) {
		console.error('[DB] 读取入群时间失败:', error.message);
		return 0;
	}
}

// 读取用户在某群的"发言次数"(active_group_ids 元素的 speakCount,只读)。
// 返回非负整数;!hasDb / 用户不存在 / 无该群记录 / 字段异常(缺失/负数/小数) → 返回 null,
// 以便上层区分"无数据"(null,不展示)与"0 次"(用户在该群尚未发言,展示 0 次)。
// 注意:parseActiveGroups 已把非法 speakCount 归一化为 0,故此处只需再校验非负整数即可。
async function dbGetUserGroupSpeakCount(env, tgid, chatId) {
	if (!hasDb(env)) return null;
	try {
		const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(String(tgid)).first();
		if (!row || !row.active_group_ids) return null;
		const groups = parseActiveGroups(row.active_group_ids);
		const found = groups.find((g) => g.id === String(chatId));
		if (!found) return null;
		return Number.isInteger(found.speakCount) && found.speakCount >= 0 ? found.speakCount : 0;
	} catch (error) {
		console.error('[DB] 读取发言次数失败:', error.message);
		return null;
	}
}

// 联网黑名单查杀:一次查询取黑名单标记 + 活跃群组原始 JSON(用户不存在返回 null)。
// 业务层(handleNetworkBlacklistKill)与 QA 测试共用,避免两次读库。
async function dbGetUserKillInfo(env, tgid) {
	if (!hasDb(env)) return null;
	try {
		const row = await env.DB.prepare('SELECT is_blacklisted, active_group_ids FROM users WHERE tgid = ?').bind(String(tgid)).first();
		if (!row) return null;
		return {
			isBlacklisted: Boolean(row.is_blacklisted),
			active_group_ids: row.active_group_ids
		};
	} catch (error) {
		console.error('[DB] 读取查杀信息失败:', error.message);
		return null;
	}
}

// 联网查杀决策(纯逻辑、无 IO,可单测):根据用户行数据判断在当前群应执行的动作。
// 语义(与需求一致):
// - 用户不存在 → { action: 'record' } 建档放行(新用户不可能在 联网黑名单);
// - 本群已有状态且非"健康"(禁言/封禁/白名单/管理员)→ { action: 'skip', status } 已处理或豁免,不重复查杀;
// - 本群无状态记录 → 视同"健康"(存量用户首次出现在本群),继续黑名单判定;
// - 状态"健康"但不在黑名单 → { action: 'skip', reason: 'not-blacklisted' };
// - 状态"健康"且 is_blacklisted=1 → { action: 'mute' } 命中 联网黑名单,禁言 + 通知。
function decideNetKillAction(row, chatId) {
	if (!row) return { action: 'record' };
	const status = parseActiveGroups(row.active_group_ids)
		.find((g) => g.id === String(chatId))?.status || GROUP_MEMBER_STATUS.HEALTHY;
	if (status !== GROUP_MEMBER_STATUS.HEALTHY) return { action: 'skip', status };
	if (!row.isBlacklisted) return { action: 'skip', reason: 'not-blacklisted' };
	return { action: 'mute' };
}

// 实例级 DB 初始化标记:首次请求完成建表+迁移后置 true,避免每请求重复检查
let dbReady = false;
// 用户黑名单实例级内存缓存:短 TTL 降低 D1 读频率(tgid → { isBlacklisted, banReason, bannedAt, fetchedAt })
const DB_USER_CACHE_TTL_MS = 5000;
let dbUserCache = new Map();

function hasDb(env) {
	return Boolean(env?.DB);
}

// 失效用户缓存:传 tgid 只清单个,不传清全部(封禁/解封/白名单变更后调用)
function invalidateDbUserCache(tgid) {
	if (tgid === undefined || tgid === null) {
		dbUserCache.clear();
	} else {
		dbUserCache.delete(String(tgid));
	}
}

// 时间戳(epoch 秒)→ 北京时间字符串;0/缺失 → "未知"
function formatTimestamp(ts) {
	if (!ts || ts <= 0) return '未知';
	const d = new Date(ts * 1000 + 8 * 3600 * 1000);
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// GKYbot 返回的 recordedDate 原始格式形如 "2025-03-17T01:17:37 [UTC+08:00]",
// /check 展示时规范化为 "2025-03-17 01:17"(与联网黑名单明细的日期格式保持一致)。
// 提取失败(空值或未来格式变化)时原样返回原始字符串,不做硬失败。
function formatGkyRecordedDate(raw) {
	if (!raw) return '';
	const match = String(raw).match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
	return match ? `${match[1]} ${match[2]}` : String(raw);
}

// 时间戳(epoch 秒)→ 相对当前时刻的"多久之前"文案(不含括号),用于 /check "入群时间"行的相对时长。
// 2026-10-13 新增:与 formatTimestamp 配套,产出 "2026-10-05 19:24（7天前）" 中的 "7天前" 部分。
// 规则(用户定稿):
//   - diffSec < 1 小时(含负数/未来时钟偏差)→ "N分钟前"(N 向下取整,1..59;不足 1 分钟按 "1分钟前";2026-10-13 改版,弃用原 "刚刚");
//   - 1 小时 ≤ diffSec < 24 小时 → "N小时前"(N 向下取整,1..23);
//   - diffSec ≥ 24 小时 → 以日历视角做 年/月/天 逐级借位,省略所有为零的单位后拼接("1月7天前"/"1年22天前")。
// ⚠️ 时区陷阱(必须遵守):Cloudflare Workers 生产运行时时区为 UTC,而"入群时间"语义为 UTC+8
//   (与 formatTimestamp 对齐)。取日历字段必须先把时间戳 +8h 平移,再调用 getUTC* 系列方法;
//   严禁使用本地时区的 getFullYear()/getMonth()/getDate()/getHours() 等,否则本机(GMT+8)测试通过、
//   生产(UTC)显示错误。
function formatRelativeTime(joinedAtSec, nowSec = Math.floor(Date.now() / 1000)) {
	const diffSec = nowSec - joinedAtSec;
	if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}分钟前`;
	if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;

	// 以 UTC+8 视角分解日历字段(与 formatTimestamp 同手法:先平移 8 小时再取 getUTC*)
	const decomposeUtc8 = (ts) => {
		const d = new Date((ts + 8 * 3600) * 1000);
		return {
			y: d.getUTCFullYear(),
			m: d.getUTCMonth() + 1,
			d: d.getUTCDate(),
			h: d.getUTCHours(),
			mi: d.getUTCMinutes(),
			s: d.getUTCSeconds()
		};
	};
	// 求 y 年 m 月(1-based)的天数:取 m 月最后一天(闰年由 Date 自动处理)
	const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

	const join = decomposeUtc8(joinedAtSec);
	const now = decomposeUtc8(nowSec);
	// 逐级借位:秒不满借 1 分钟,分不满借 1 小时,时不满借 1 天
	if (now.s < join.s) { now.s += 60; now.mi -= 1; }
	if (now.mi < join.mi) { now.mi += 60; now.h -= 1; }
	if (now.h < join.h) { now.h += 24; now.d -= 1; }
	let days = now.d - join.d;
	// 日为负时向"上一个月"继续借天:单次借位可能不够
	//(如 3-01 减 1-31:先借 2 月 28 天仍为负,再借 1 月 31 天才够)
	while (days < 0) {
		now.m -= 1;
		if (now.m < 1) { now.m = 12; now.y -= 1; }
		days += daysInMonth(now.y, now.m);
	}
	let months = now.m - join.m;
	if (months < 0) { months += 12; now.y -= 1; }
	const years = now.y - join.y;

	// 省略为零的单位,从大到小拼接(diffSec ≥ 24h 时至少含 "1天",不会全零)
	const parts = [];
	if (years > 0) parts.push(`${years}年`);
	if (months > 0) parts.push(`${months}月`);
	if (days > 0) parts.push(`${days}天`);
	return `${parts.join('')}前`;
}

// 时间戳(epoch 秒)→ "剩余时长"文案(不含括号、无空格),2026-11-25 新增:
// 与 formatTimestamp 配套,产出 /check 禁言"解禁时间"行中 "（还剩2小时）" 的 "还剩" 之后那段。
// 规则(用户定稿,与 formatRelativeTime 排版风格一致,仅方向相反:一个往前数、一个往后数):
//   - 非有限数 / diff<=0 → 空串(是否"已过期"由调用方判断,本函数不产出"已过期"文案,
//     避免调用方误把"已过期"塞进"还剩…"括号里);
//   - diff < 60 秒   → "不足1分钟";
//   - diff < 3600 秒 → "N分钟"(N 向下取整);
//   - diff < 86400 秒→ "N小时" / "N小时M分钟"(分钟为 0 时省略,不留 "0分钟" 尾巴);
//   - 其余           → "N天" / "N天M小时"(小时为 0 时省略)。
// 纯函数:只依赖入参(nowSec 缺省取当前秒),不读外部状态、不抛错。
function formatRemainingTime(untilSec, nowSec = Math.floor(Date.now() / 1000)) {
	if (!Number.isFinite(untilSec) || !Number.isFinite(nowSec)) return '';
	const diffSec = Math.floor(untilSec - nowSec);
	if (diffSec <= 0) return '';
	if (diffSec < 60) return '不足1分钟';
	if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟`;
	if (diffSec < 86400) {
		const hours = Math.floor(diffSec / 3600);
		const minutes = Math.floor((diffSec % 3600) / 60);
		return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
	}
	const days = Math.floor(diffSec / 86400);
	const hours = Math.floor((diffSec % 86400) / 3600);
	return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
}

// 幂等建表 + 旧库列级升级(SQLite ALTER TABLE ADD COLUMN 补齐缺失列):
// 新库直接按 DB_SCHEMA_SQL 全量建表;已上线的旧库 CREATE TABLE IF NOT EXISTS 不会补列,
// 这里用 PRAGMA table_info 检查缺失列并逐个补齐,保证旧数据不丢、新字段有默认值。
//
// ⚠️ D1 与真 SQLite 的差异(必须忽略此坑的请打住):
//   - 真 SQLite 的 `connection.exec(sql)` / `db.exec(sql)` 接受任意换行/多语句,一次可吃多条以 `;` 分隔的 SQL;
//   - D1 Workers 绑定的 `env.DB.exec(sql)` 按 `\n` 分隔多条查询,每条查询必须在一行内完成
//     (官方文档原话:"The input can be one or multiple queries separated by `\n`.")。
//     多行排版 SQL(如建表语句)首行未写完就会报 `incomplete input`;QA 在 node:sqlite 测试里
//     能跑过(那是真 SQLite 的 exec 语义)不代表生产环境 OK。
//   - DB.batch 只能装 DML(prepared statement),不能装 DDL。所以多张表只能用循环 exec。
//   - 此处把 DB_SCHEMA_SQL 按 `;` 拆开,每条语句压成单行并以 `;` 结尾,再逐条 exec
//     (模板字符串保持可读排版,运行时由 flattenSqlStatements 压平),保证传给 D1 的每条 SQL
//     都是一行完整语句。
// 把多行 SQL 模板压成"单行完整语句"列表:按 `;` 拆分,折叠换行/缩进/多余空白为单个空格,
// 跳过空段并补回结尾分号(D1 exec 需要)。只折叠空白,不改动单引号字符串字面量(DEFAULT '[]' 等)。
function flattenSqlStatements(multiSql) {
	return multiSql
		.split(';')
		.map((stmt) => stmt.replace(/\s+/g, ' ').trim())
		.filter((stmt) => stmt.length > 0)
		.map((stmt) => stmt + ';');
}
async function ensureDbSchema(env) {
	for (const sql of flattenSqlStatements(DB_SCHEMA_SQL)) {
		await env.DB.exec(sql);
	}
	const colsRes = await env.DB.prepare('PRAGMA table_info(users)').all();
	const cols = (colsRes.results || []).map((c) => c.name);
	const upgradeCols = [
		['is_gky_blacklisted', 'INTEGER NOT NULL DEFAULT 0'],
		['banned_by', "TEXT NOT NULL DEFAULT ''"],
		['unbanned_by', "TEXT NOT NULL DEFAULT ''"],
		['last_self_unban_at', 'INTEGER NOT NULL DEFAULT 0']
	];
	for (const [name, def] of upgradeCols) {
		if (!cols.includes(name)) {
			await env.DB.exec(`ALTER TABLE users ADD COLUMN ${name} ${def};`);
			console.log(`[DB] 升级 users 表: 新增列 ${name}`);
		}
	}
	return true;
}

// 惰性初始化:建表/升级 + 检查 KV 迁移状态,未完成则执行迁移。
// 返回是否已就绪;无 D1 绑定返回 false(上层走 KV 回退)。
async function ensureDbReady(env) {
	if (dbReady) return true;
	if (!hasDb(env)) return false;
	try {
		await ensureDbSchema(env);
		const row = await env.DB.prepare('SELECT value FROM schema_meta WHERE key = ?').bind(DB_KV_IMPORT_KEY).first();
		if (row?.value === 'done') {
			dbReady = true;
			return true;
		}
		const result = await migrateFromKV(env);
		if (result.migrated) dbReady = true;
		return result.migrated;
	} catch (error) {
		console.error('[DB] 初始化失败:', error.message);
		return false;
	}
}

// DB 是否已确认就绪:绑定 D1 且本实例完成建表+迁移。
// 未就绪时上层读写回退 KV,避免迁移窗口期打空表漏放黑名单。
function isDbReady(env) {
	return dbReady && hasDb(env);
}

// KV → D1 一次性数据迁移(幂等):
// - 抢锁:INSERT OR IGNORE 写入 kv_imported_v1='started:<时间戳>',changes=1 的实例负责导入;
// - 导入:KV blacklist → is_blacklisted=1(缺失时间填默认 0),KV ad_admin_list → can_report=1;
// - 完成:标记 'done';失败回滚锁,下次请求重试。
// - 锁租约:锁携带时间戳,持锁实例崩溃后锁超龄(>120s)由其他实例清除并重新抢锁,防止迁移永久停滞。
async function migrateFromKV(env) {
	if (!hasDb(env)) return { migrated: false, error: 'no-db' };
	try {
		// 幂等建表 + 旧库列升级(即使 ensureDbReady 已执行过,双保险)
		await ensureDbSchema(env);

		const lockTs = Math.floor(Date.now() / 1000);
		const lockRes = await env.DB.prepare(
			'INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)'
		).bind(DB_KV_IMPORT_KEY, 'started:' + lockTs).run();
		const isMigrator = lockRes.meta?.changes === 1;

		if (!isMigrator) {
			// 其他实例正在迁移/已完成:轮询等待迁移者写 'done'(每次 100ms,最多 DB_MIGRATE_WAIT_MS)
			const waitedUntil = Date.now() + DB_MIGRATE_WAIT_MS;
			while (Date.now() < waitedUntil) {
				const row = await env.DB.prepare('SELECT value FROM schema_meta WHERE key = ?').bind(DB_KV_IMPORT_KEY).first();
				if (row?.value === 'done') return { migrated: true, imported: true };
				if (row?.value && String(row.value).startsWith('started:')) {
					const startedTs = Number(String(row.value).slice('started:'.length));
					if (Number.isFinite(startedTs) && Date.now() / 1000 - startedTs > DB_MIGRATE_LOCK_TTL_SECONDS) {
						// 陈旧锁:持锁实例崩溃/被回收,清除后重新抢锁(递归一次)
						await env.DB.prepare('DELETE FROM schema_meta WHERE key = ?').bind(DB_KV_IMPORT_KEY).run();
						return await migrateFromKV(env);
					}
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			// 等待超时(迁移者仍在进行或锁未超龄):返回未就绪,
			// ensureDbReady 不会置 dbReady,本请求读写回退 KV,下次请求继续尝试
			return { migrated: false, error: 'migration-wait-timeout' };
		}

		// 读 KV 旧数据;KV 未绑定则视为无旧数据直接跳过。
		// 区分两类错误:KV 基础设施故障(网络/配额)→ 抛错回滚锁,下次请求重试;
		//               脏数据(值不是合法 JSON / 非数组)→ 跳过并警告,不中断迁移(否则坏数据会永久阻塞迁移)。
		let blacklist = [];
		if (env.KV) {
			try {
				const rawStr = await env.KV.get('blacklist');
				if (rawStr !== null) {
					try {
						const parsed = JSON.parse(rawStr);
						if (Array.isArray(parsed)) blacklist = parsed;
						else console.error('[DB] KV blacklist 非数组,跳过(需人工检查 KV): typeof=' + typeof parsed);
					} catch (jsonErr) {
						console.error('[DB] KV blacklist 不是合法 JSON,跳过(需人工检查 KV):', jsonErr.message);
					}
				}
			} catch (error) {
				throw new Error('读取 KV blacklist 失败: ' + error.message);
			}
		}
		let adAdminList = [];
		if (env.KV) {
			try {
				const rawStr = await env.KV.get('ad_admin_list');
				if (rawStr !== null) {
					try {
						const parsed = JSON.parse(rawStr);
						if (Array.isArray(parsed)) adAdminList = parsed;
						else console.error('[DB] KV ad_admin_list 非数组,跳过(需人工检查 KV): typeof=' + typeof parsed);
					} catch (jsonErr) {
						console.error('[DB] KV ad_admin_list 不是合法 JSON,跳过(需人工检查 KV):', jsonErr.message);
					}
				}
			} catch (error) {
				throw new Error('读取 KV ad_admin_list 失败: ' + error.message);
			}
		}

		const now = Math.floor(Date.now() / 1000);
		// 过滤无效元素:仅保留 number/string 标量,对象/数组/布尔/null 等一律跳过
		// (否则对象会被 String() 化成 '[object Object]' 作为 tgid 入库产生脏行)
		const isScalarTgid = (t) => (typeof t === 'number' || typeof t === 'string') && String(t) !== '';
		const validBlacklist = blacklist.filter(isScalarTgid);
		const validAdAdminList = adAdminList.filter(isScalarTgid);
		const stmts = [];
		for (const tgid of validBlacklist) {
			stmts.push(env.DB.prepare(
				`INSERT INTO users (tgid, is_blacklisted, ban_reason, banned_at, created_at)
				 VALUES (?, 1, ?, ?, ?)
				 ON CONFLICT(tgid) DO UPDATE SET
				   is_blacklisted = 1,
				   ban_reason = excluded.ban_reason,
				   banned_at = excluded.banned_at`
			).bind(String(tgid), DB_BAN_REASON_MAP.ban, DB_DEFAULT_UNKNOWN_TIME, now));
		}
		for (const tgid of validAdAdminList) {
			stmts.push(env.DB.prepare(
				`INSERT INTO users (tgid, can_report, created_at)
				 VALUES (?, 1, ?)
				 ON CONFLICT(tgid) DO UPDATE SET can_report = 1`
			).bind(String(tgid), now));
		}
		if (stmts.length > 0) {
			// 分批写入,避免单请求 batch 过大超限
			for (let i = 0; i < stmts.length; i += 100) {
				await env.DB.batch(stmts.slice(i, i + 100));
			}
		}

		await env.DB.prepare("UPDATE schema_meta SET value = 'done' WHERE key = ?").bind(DB_KV_IMPORT_KEY).run();
		console.log(`[DB] KV → D1 迁移完成: blacklist=${validBlacklist.length}, ad_admin_list=${validAdAdminList.length}`);
		return { migrated: true, importedBlacklist: validBlacklist.length, importedAdAdmins: validAdAdminList.length };
	} catch (error) {
		// 回滚锁,允许下次重试(已插入部分通过 ON CONFLICT 幂等,重复执行安全)
		try {
			await env.DB.prepare('DELETE FROM schema_meta WHERE key = ?').bind(DB_KV_IMPORT_KEY).run();
		} catch (_) { }
		console.error('[DB] KV → D1 迁移失败:', error.message);
		return { migrated: false, error: error.message };
	}
}

// 记录用户活动:tgid 唯一标识,每次收到消息时更新资料快照 / 最后对话时间 / 活跃群组 / 消息计数。
// 群聊(chat.type 为 group/supergroup)才把 chat.id 并入活跃群组数组;私聊只更新档案与时间。
// 2026-10 新增"按群发言次数"(active_group_ids 元素 speakCount):
//   - 群聊:本条消息即一次发言 → 本群元素 speakCount = (已有值||0) + 1;新元素 speakCount 从 1 起算
//     (joinedAt 仍置 0:发言 ≠ 入群,严禁在发言路径写入 now);
//   - 私聊:不触碰 active_group_ids,speakCount 不涉及;
//   - ⚠️ 计数与"资料快照/消息计数"共用同一次 UPSERT(INSERT ... ON CONFLICT DO UPDATE),
//     绝不为计数额外增加一次写库;
//   - 返回 { speakCount, isGroupChat }:群聊返回"本群自增后的发言次数"(以实际写库值为准,写库失败返回 0),
//     私聊/无 DB/异常一律返回 { speakCount: 0, isGroupChat: false }。契约:永不向上抛错。
async function recordUserActivity(message, env) {
	if (!isDbReady(env)) return { speakCount: 0, isGroupChat: false };
	const from = message?.from;
	if (!from || from.id === undefined || from.id === null) return { speakCount: 0, isGroupChat: false };
	const chat = message?.chat;
	const tgid = String(from.id);
	const now = Math.floor(Date.now() / 1000);
	const isGroupChat = chat?.type === 'group' || chat?.type === 'supergroup';

	if (isGroupChat && chat?.id !== undefined && chat.id !== null) {
		// 群聊:先读活跃群组数组(元素 {id, status, joinedAt, speakCount}),合并当前群后写回。
		// 收到消息说明该用户当前在本群可发言 → 刷新本群状态为"健康"
		// (曾被禁言/封禁的用户若恢复发言,再次发言时状态自动回正)。
		// 已知竞态:同一用户并发在多个群发言时,读-改-写可能丢失一个群 ID / 丢失若干次计数
		// (概率极低:单用户消息经 Webhook 串行到达,且群数量有限;如需严格可改规范化子表)。
		const chatIdStr = String(chat.id);
		let groupIds = [];
		try {
			const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(tgid).first();
			if (row?.active_group_ids) {
				groupIds = parseActiveGroups(row.active_group_ids); // 兼容旧格式与非法 JSON,不抛错
			}
		} catch (error) {
			console.error('[DB] 读取活跃群组失败:', error.message);
		}
		const existingGroup = groupIds.find((g) => g.id === chatIdStr);
		// 管理员在群内发言 → 标记"管理员";普通成员 → "健康"
		// (管理员豁免:任一主群管理员即使 DB 中残留禁言/封禁标记,发言时也回正为"管理员")
		const isAdmin = await isGroupAdmin(tgid);
		// 白名单豁免保持:被管理员显式加入本群白名单的用户,其"白名单"状态不因发言回正为"健康",
		// 否则下一条消息会被"联网黑名单自动查杀"再次禁言(白名单 = 本群免查杀豁免)。
		const refreshedStatus = existingGroup?.status === GROUP_MEMBER_STATUS.WHITELISTED
			? GROUP_MEMBER_STATUS.WHITELISTED
			: (isAdmin ? GROUP_MEMBER_STATUS.ADMIN : GROUP_MEMBER_STATUS.HEALTHY);
		// 管理员发言 → 顺手修复黑名单数据层(历史遗留的 is_blacklisted=1 管理员行清为 0)
		if (isAdmin) {
			await dbClearBlacklistStatus(env, tgid);
		}
		// 本群发言计数自增:已有元素 → 已有值(经 parseActiveGroups 归一化) + 1;新元素 → 1
		const prevSpeakCount = existingGroup && Number.isInteger(existingGroup.speakCount) && existingGroup.speakCount > 0
			? existingGroup.speakCount
			: 0;
		const nextSpeakCount = prevSpeakCount + 1;
		if (existingGroup) {
			existingGroup.status = refreshedStatus;
			existingGroup.speakCount = nextSpeakCount;
		} else {
			// 新群组元素:joinedAt 置 0(未知);发言 ≠ 入群,严禁在此写入 now。speakCount 从 1 起算。
			groupIds.push({ id: chatIdStr, status: refreshedStatus, joinedAt: 0, speakCount: nextSpeakCount });
		}

		try {
			await env.DB.prepare(
				`INSERT INTO users (tgid, first_name, last_name, username, is_bot, last_active_at, active_group_ids, created_at, message_count)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
				 ON CONFLICT(tgid) DO UPDATE SET
				   first_name = excluded.first_name,
				   last_name = excluded.last_name,
				   username = excluded.username,
				   is_bot = excluded.is_bot,
				   last_active_at = excluded.last_active_at,
				   active_group_ids = excluded.active_group_ids,
				   message_count = message_count + 1`
			).bind(tgid, from.first_name || '', from.last_name || '', from.username || '', from.is_bot ? 1 : 0, now, JSON.stringify(groupIds), now).run();
		} catch (error) {
			console.error('[DB] 记录用户活动失败(群聊):', error.message);
			return { speakCount: 0, isGroupChat: true };
		}
		return { speakCount: nextSpeakCount, isGroupChat: true };
	} else {
		// 私聊/其他:仅更新档案与时间,不触碰 active_group_ids(避免覆盖既有群记录)
		try {
			await env.DB.prepare(
				`INSERT INTO users (tgid, first_name, last_name, username, is_bot, last_active_at, created_at, message_count)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 1)
				 ON CONFLICT(tgid) DO UPDATE SET
				   first_name = excluded.first_name,
				   last_name = excluded.last_name,
				   username = excluded.username,
				   is_bot = excluded.is_bot,
				   last_active_at = excluded.last_active_at,
				   message_count = message_count + 1`
			).bind(tgid, from.first_name || '', from.last_name || '', from.username || '', from.is_bot ? 1 : 0, now, now).run();
		} catch (error) {
			console.error('[DB] 记录用户活动失败(私聊):', error.message);
		}
		return { speakCount: 0, isGroupChat: false };
	}
}

// 管理员黑名单数据修复:将 is_blacklisted 清 0(保留 ban_reason/banned_at/banned_by 作审计痕迹)。
// 识别到任一主群管理员时调用,保证数据层与查询层一致(主群管理员 is_blacklisted 恒为 0,
// D1 控制台/任何直接读库的路径看到的都是 0,而非仅查询层豁免)。
// 与 /unban 不同:不写 last_unban_at/unbanned_by(这是系统自动豁免,不是管理员的解封动作)。
// 返回 true 表示实际清除了脏数据,false 表示无需处理(本就为 0 或用户不存在或失败)。
async function dbClearBlacklistStatus(env, tgid) {
	if (!hasDb(env)) return false;
	try {
		const info = await env.DB.prepare(
			'UPDATE users SET is_blacklisted = 0 WHERE tgid = ? AND is_blacklisted = 1'
		).bind(String(tgid)).run();
		const cleared = Boolean(info?.meta?.changes);
		if (cleared) {
			console.log(`[DB] 管理员黑名单数据修复: tgid=${tgid} is_blacklisted 已清为 0`);
			invalidateDbUserCache(String(tgid));
		}
		return cleared;
	} catch (error) {
		console.error('[DB] 管理员黑名单数据修复失败:', error.message);
		return false;
	}
}

// D1 版黑名单查询(带 5s 实例级缓存);无 D1 绑定直接返回未命中(上层 hasDb 已分流,此处为防御)
// 管理员豁免:即使 DB 中 is_blacklisted=1,任一主群管理员也永远视为未拉黑(查询结果恒为 0)。
// 豁免在写入层(dbAddToBlacklist)已拒绝管理员入库,这里兜底历史数据/绕过写入层的存量脏数据,
// 并在命中时顺手把数据层 is_blacklisted 清 0(一次查询即修复,下次控制台刷新即见 0)。
async function dbCheckBlacklist(env, userId) {
	if (!hasDb(env)) return { isBlacklisted: false, message: null };
	const tgid = String(userId);
	const now = Date.now();
	const cached = dbUserCache.get(tgid);
	if (cached && (now - cached.fetchedAt) < DB_USER_CACHE_TTL_MS) {
		return cached.isBlacklisted
			? { isBlacklisted: true, message: '❌ 您的TGID在联网黑名单中，请自行联系管理员解封。', banReason: cached.banReason, bannedAt: cached.bannedAt, bannedBy: cached.bannedBy }
			: { isBlacklisted: false, message: null };
	}
	try {
		const row = await env.DB.prepare('SELECT is_blacklisted, ban_reason, banned_at, banned_by FROM users WHERE tgid = ?').bind(tgid).first();
		let isBlacklisted = Boolean(row?.is_blacklisted);
		const banReason = row?.ban_reason || '';
		const bannedAt = row?.banned_at || 0;
		// 操作人 tgid(TEXT;空字符串=旧数据无记录),供 /check 展示封禁操作人
		const bannedBy = row?.banned_by || '';
		// 命中黑名单 → 复核是否为任一主群管理员,是则视为未拉黑并修复数据层(主群管理员 is_blacklisted 永远为 0)
		if (isBlacklisted && await isGroupAdmin(tgid)) {
			console.log(`[DB] 黑名单豁免: tgid=${tgid} 是群组管理员,视为未拉黑`);
			isBlacklisted = false;
			await dbClearBlacklistStatus(env, tgid);
		}
		dbUserCache.set(tgid, { isBlacklisted, banReason, bannedAt, bannedBy, fetchedAt: now });
		return isBlacklisted
			? { isBlacklisted: true, message: '❌ 您的TGID在联网黑名单中，请自行联系管理员解封。', banReason, bannedAt, bannedBy }
			: { isBlacklisted: false, message: null };
	} catch (error) {
		console.error('检查黑名单时出错:', error);
		return { isBlacklisted: false, message: null };
	}
}

// D1 版添加黑名单:source ∈ ad/spam/ban,映射 ban_reason 并记录封禁时间与处理人 tgid
// operatorId: 处理人 tgid(溯源)——/ad 传举报发起人, /spam、/ban 传操作管理员
// 管理员豁免:任一主群管理员(含群主)一律拒绝加入黑名单(写入层保证 is_blacklisted 恒为 0)
async function dbAddToBlacklist(env, userId, source, operatorId) {
	if (!hasDb(env)) return { success: false, message: '❌ 未绑定D1数据库' };
	const tgid = String(userId);
	const operator = operatorId === undefined || operatorId === null ? '' : String(operatorId);
	const now = Math.floor(Date.now() / 1000);
	const banReason = DB_BAN_REASON_MAP[source] || DB_BAN_REASON_MAP.ban;
	try {
		// 管理员豁免优先:先确认身份再判断是否已存在(管理员永远不允许入黑名单)
		if (await isGroupAdmin(tgid)) {
			console.log(`[DB] 黑名单写入拒绝: tgid=${tgid} 是群组管理员,不允许加入黑名单`);
			// 顺手修复存量脏数据(历史遗留的 is_blacklisted=1 管理员行)
			await dbClearBlacklistStatus(env, tgid);
			return { success: false, adminExempt: true, message: '⚠️ 该用户是群组管理员，不能加入联网黑名单' };
		}
		const existing = await env.DB.prepare('SELECT is_blacklisted FROM users WHERE tgid = ?').bind(tgid).first();
		if (existing?.is_blacklisted) {
			return { success: false, alreadyExists: true, message: '⚠️ 该用户已在联网黑名单中' };
		}
		await env.DB.prepare(
			`INSERT INTO users (tgid, is_blacklisted, ban_reason, banned_at, banned_by, created_at)
			 VALUES (?, 1, ?, ?, ?, ?)
			 ON CONFLICT(tgid) DO UPDATE SET
			   is_blacklisted = 1,
			   ban_reason = excluded.ban_reason,
			   banned_at = excluded.banned_at,
			   banned_by = excluded.banned_by`
		).bind(tgid, banReason, now, operator, now).run();
		invalidateDbUserCache(tgid);
		return { success: true, message: `✅ 已将用户 <code>${userId}</code> 添加到联网黑名单` };
	} catch (error) {
		console.error('添加黑名单时出错:', error);
		return { success: false, message: '❌ 添加黑名单失败: ' + error.message };
	}
}

// D1 版移除黑名单:清除标记/原因/时间,记录解封时间与处理人 tgid(溯源)
// operatorId: 处理人 tgid——/unban 传操作管理员;自助解封传用户本人
async function dbRemoveFromBlacklist(env, userId, operatorId) {
	if (!hasDb(env)) return { success: false, message: '❌ 未绑定D1数据库' };
	const tgid = String(userId);
	const operator = operatorId === undefined || operatorId === null ? '' : String(operatorId);
	try {
		const row = await env.DB.prepare('SELECT is_blacklisted FROM users WHERE tgid = ?').bind(tgid).first();
		if (!row?.is_blacklisted) {
			return { success: false, notFound: true, message: `⚠️ 用户 <code>${tgid}</code> 不在联网黑名单中` };
		}
		await env.DB.prepare(
			'UPDATE users SET is_blacklisted = 0, ban_reason = ?, banned_at = ?, last_unban_at = ?, unbanned_by = ? WHERE tgid = ?'
		).bind('', DB_DEFAULT_UNKNOWN_TIME, Math.floor(Date.now() / 1000), operator, tgid).run();
		invalidateDbUserCache(tgid);
		return { success: true, message: `✅ 已将用户 <code>${userId}</code> 从联网黑名单中移除` };
	} catch (error) {
		console.error('移除黑名单时出错:', error);
		return { success: false, message: '❌ 移除黑名单失败: ' + error.message };
	}
}

// ========================================================
// 自助解封防刷冷却(10 分钟):
// - 背景:用户狂发解封口令("我不是广告狗…")会反复触发解封流程并向主群广播解封通知;
// - 处理口令前先"抢占冷却名额":10 分钟内已触发过 → 拒绝本次请求并告知可重试时间,
//   不执行解封、不向主群广播;放行则冷却时间戳原子刷新,本次解封流程继续;
// - 名额抢占是原子的:INSERT ON CONFLICT DO UPDATE ... WHERE 上次触发已超冷却时长,
//   并发到达的多条口令只有一条放行(读-改-写两段式会被并发击穿,故不用);
// - 冷却时间戳存 users.last_self_unban_at(D1);未绑定 D1 回退 KV(selfunban_cd:<tgid>,
//   键 TTL 与冷却时长一致,到期自动消失即恢复资格);
// - DB/KV 故障 fail-open 放行,不因基础设施问题阻断正常解封(与 checkBlacklist 容错策略一致);
// - 时间展示:Telegram Bot API 的 message.from 不提供用户时区字段,无法可靠获知用户时区,
//   按需求回退为同时展示 UTC 标准时间与东八区(北京时间)时间,用户可自行换算。
// ========================================================
const SELF_UNBAN_COOLDOWN_SECONDS = 600;
// KV 回退方案的冷却键前缀;值 = 上次触发时间(epoch 秒),键带 TTL 自动过期
const SELF_UNBAN_KV_KEY_PREFIX = 'selfunban_cd:';

// (D1)原子抢占自助解封冷却名额,返回 { allowed, lastAt }:
// - allowed=true:名额已抢占(last_self_unban_at 已刷新为 now),本次解封流程放行;
// - allowed=false:仍在冷却期,lastAt = 上次触发时间(epoch 秒,供计算可重试时间);
// - nowTs 可注入(epoch 秒,测试用),缺省取当前时间。
// SQL 语义:行不存在 → INSERT(changes=1 放行);行存在且 last_self_unban_at <= now-冷却时长
// (从未触发/已超冷却)→ UPDATE(changes=1 放行);仍在冷却期内 → WHERE 不满足(changes=0 拒绝)。
async function dbTryAcquireSelfUnban(env, tgid, nowTs) {
	if (!hasDb(env)) return { allowed: true, lastAt: 0 };
	const tgidStr = String(tgid);
	const now = Number.isFinite(nowTs) ? Math.floor(nowTs) : Math.floor(Date.now() / 1000);
	const threshold = now - SELF_UNBAN_COOLDOWN_SECONDS;
	try {
		const info = await env.DB.prepare(
			`INSERT INTO users (tgid, last_self_unban_at, created_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(tgid) DO UPDATE SET last_self_unban_at = ?
			 WHERE users.last_self_unban_at <= ?`
		).bind(tgidStr, now, now, now, threshold).run();
		if (info?.meta?.changes === 1) {
			return { allowed: true, lastAt: now };
		}
		const row = await env.DB.prepare('SELECT last_self_unban_at FROM users WHERE tgid = ?').bind(tgidStr).first();
		return { allowed: false, lastAt: row?.last_self_unban_at || 0 };
	} catch (error) {
		console.error('[DB] 自助解封冷却判断失败(fail-open 放行):', error.message);
		return { allowed: true, lastAt: 0 };
	}
}

// 自助解封冷却名额抢占统一入口:D1 优先;未绑定 D1(或未就绪)回退 KV;两者皆无直接放行。
async function tryAcquireSelfUnbanSlot(env, userId) {
	if (isDbReady(env)) {
		return await dbTryAcquireSelfUnban(env, userId);
	}
	if (env.KV) {
		try {
			const key = SELF_UNBAN_KV_KEY_PREFIX + String(userId);
			const now = Math.floor(Date.now() / 1000);
			const raw = await env.KV.get(key);
			if (raw !== null && raw !== undefined) {
				const lastAt = parseInt(raw, 10) || 0;
				if (now - lastAt < SELF_UNBAN_COOLDOWN_SECONDS) {
					return { allowed: false, lastAt };
				}
			}
			await env.KV.put(key, String(now), { expiration_ttl: SELF_UNBAN_COOLDOWN_SECONDS });
			return { allowed: true, lastAt: now };
		} catch (error) {
			console.error('[自助解封] KV 冷却判断失败(fail-open 放行):', error.message);
			return { allowed: true, lastAt: 0 };
		}
	}
	return { allowed: true, lastAt: 0 };
}

// 时间戳(epoch 秒)→ UTC 标准时间字符串;0/缺失 → "未知"
function formatUtcTimestamp(ts) {
	if (!ts || ts <= 0) return '未知';
	const d = new Date(ts * 1000);
	const pad = (n) => String(n).padStart(2, '0');
	return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// 自助解封可重试时间文案:Telegram 不提供用户时区 → UTC 标准时间 + 东八区(北京时间)双行展示
function formatSelfUnbanRetryTime(ts) {
	if (!ts || ts <= 0) return '未知';
	return `🌍 标准时间: <code>${formatUtcTimestamp(ts)}</code>\n🇨🇳 北京时间: <code>${formatTimestamp(ts)}</code>`;
}

// 自助解封冷却提示文案(HTML;retryAtTs = 可再次使用自助解封的起始时间 epoch 秒)
function buildSelfUnbanCooldownMessage(retryAtTs) {
	return `⏳ <b>操作过于频繁</b>\n\n由于您近期已使用过自助解封，现将暂时不再处理您的自助解封请求。\n\n⏰ 请在以下时间之后再次使用自助解封：\n${formatSelfUnbanRetryTime(retryAtTs)}`;
}

// D1 版同步 GKY 黑名单状态(/check 查到 GKY 封禁记录时调用,后期可直接按此字段筛选)
async function dbSetGkyBlacklistStatus(env, userId, isGkyBanned) {
	if (!hasDb(env)) return;
	try {
		await env.DB.prepare(
			`INSERT INTO users (tgid, is_gky_blacklisted, created_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(tgid) DO UPDATE SET is_gky_blacklisted = excluded.is_gky_blacklisted`
		).bind(String(userId), isGkyBanned ? 1 : 0, Math.floor(Date.now() / 1000)).run();
	} catch (error) {
		console.error('[DB] 更新 GKY 黑名单状态失败:', error.message);
	}
}

// D1 版读取 /add_ad_admin 白名单(tgid 数组,兼容旧调用方)
async function dbGetAdAdminList(env) {
	if (!hasDb(env)) return [];
	try {
		const res = await env.DB.prepare('SELECT tgid FROM users WHERE can_report = 1').all();
		return (res.results || []).map((r) => r.tgid);
	} catch (error) {
		console.error('[/ad] 读取 ad_admin_list 失败:', error.message);
		return [];
	}
}

// D1 版整体保存 /add_ad_admin 白名单:先全量清零,再逐个置位(list 为权威)
async function dbSaveAdAdminList(env, list) {
	if (!hasDb(env)) return false;
	try {
		const now = Math.floor(Date.now() / 1000);
		const stmts = [env.DB.prepare('UPDATE users SET can_report = 0 WHERE can_report = 1')];
		for (const tgid of list) {
			if (tgid === undefined || tgid === null || String(tgid) === '') continue;
			stmts.push(env.DB.prepare(
				`INSERT INTO users (tgid, can_report, created_at)
				 VALUES (?, 1, ?)
				 ON CONFLICT(tgid) DO UPDATE SET can_report = 1`
			).bind(String(tgid), now));
		}
		await env.DB.batch(stmts);
		invalidateDbUserCache();
		return true;
	} catch (error) {
		console.error('[/ad] 保存 ad_admin_list 失败:', error.message);
		return false;
	}
}

// D1 版举报资格判断(/add_ad_admin 白名单)
async function dbIsAdAllowlisted(env, userId) {
	if (!hasDb(env)) return false;
	try {
		const row = await env.DB.prepare('SELECT can_report FROM users WHERE tgid = ?').bind(String(userId)).first();
		return Boolean(row?.can_report);
	} catch (error) {
		console.error('[/ad] 判断举报资格失败:', error.message);
		return false;
	}
}

// 登记一条待自动删除的群内通知消息(chat_id 存字符串,delete_at = 当前时间 + delayMs)。
// - 无 D1 绑定 / 无有效 chatId 或 messageId → 返回 false(静默降级,不抛错);
// - 本层只做数据访问,不调用 Telegram API;失败仅记日志并返回 false。
async function dbAddPendingMessageDeletion(env, chatId, messageId, delayMs) {
	if (!hasDb(env)) return false;
	const chatIdNum = Number(chatId);
	const messageIdNum = Number(messageId);
	if (!Number.isFinite(chatIdNum) || !Number.isFinite(messageIdNum) || messageIdNum <= 0) return false;
	const delay = Number.isFinite(delayMs) && delayMs > 0 ? Math.floor(delayMs) : 0;
	const now = Date.now();
	try {
		await env.DB.prepare(
			'INSERT INTO pending_message_deletions (chat_id, message_id, delete_at, attempts, created_at) VALUES (?, ?, ?, 0, ?)'
		).bind(String(chatId), messageIdNum, now + delay, now).run();
		return true;
	} catch (error) {
		console.error('[DB] 登记待删通知失败:', error.message);
		return false;
	}
}

// 取出已到期的待删通知(delete_at <= nowMs),按到期时间升序最多 limit 条。
// - 无 D1 绑定 / 查询异常 → 返回 [](静默降级,不抛错);
// - limit 归一化为正整数(非法 / 缺省按 NOTICE_SWEEP_MAX_BATCH)。
async function dbListDueMessageDeletions(env, nowMs, limit) {
	if (!hasDb(env)) return [];
	const max = Number.isInteger(limit) && limit > 0 ? limit : NOTICE_SWEEP_MAX_BATCH;
	try {
		const res = await env.DB.prepare(
			'SELECT id, chat_id, message_id FROM pending_message_deletions WHERE delete_at <= ? ORDER BY delete_at LIMIT ?'
		).bind(Number(nowMs) || 0, max).all();
		return res?.results || [];
	} catch (error) {
		console.error('[DB] 读取待删通知失败:', error.message);
		return [];
	}
}

// 删除一条待删通知(清扫成功后调用):失败仅记日志并返回 false,不抛错。
async function dbRemovePendingMessageDeletion(env, id) {
	if (!hasDb(env)) return false;
	try {
		await env.DB.prepare('DELETE FROM pending_message_deletions WHERE id = ?').bind(id).run();
		return true;
	} catch (error) {
		console.error('[DB] 移除待删通知失败:', error.message);
		return false;
	}
}

// 标记一条待删通知本轮删除失败:attempts + 1;累计达到 5 次后直接丢弃该行,防止失败项永久堆积。
// - 无 D1 绑定 → 返回 false;整体 try/catch,失败仅记日志,不抛错。
async function dbFailPendingMessageDeletion(env, id) {
	if (!hasDb(env)) return false;
	try {
		await env.DB.prepare('UPDATE pending_message_deletions SET attempts = attempts + 1 WHERE id = ?').bind(id).run();
		await env.DB.prepare('DELETE FROM pending_message_deletions WHERE id = ? AND attempts >= 5').bind(id).run();
		return true;
	} catch (error) {
		console.error('[DB] 标记待删通知失败:', error.message);
		return false;
	}
}
// [DB-LAYER-END]

// ========================================================
// 多主群核心辅助(纯逻辑/系统广播/群信息聚合;供业务层与 QA 静态切片)
// ========================================================
// 概要:
// - GROUP_ID_SET 为唯一权威主群数据源,数组内所有主群完全对等;
// - 管理员豁免 = 任一主群管理员;命令权限口径 = 任一主群管理员;
// - 系统后台通知(如自助解封后向主群上报、GKY 二次审核上报)→ 广播到所有主群;
// - /ad 投票等"动作发生在哪个主群就只在哪个主群处理",不跨群广播。

// 解析 GROUP_ID 环境变量(英文逗号分隔的多主群数组)为规范化 chatId 字符串数组:
// - 按英文逗号拆分,trim 每段,跳过空段,Set 去重并保持首次出现顺序;
// - 无逗号的单值完全兼容;全角逗号/中文逗号等非英文逗号不参与拆分(视为单值的一部分)。
function parseGroupIdSet(raw) {
	if (raw === undefined || raw === null) return [];
	const seen = new Set();
	const result = [];
	for (const part of String(raw).split(',')) {
		const trimmed = part.trim();
		if (trimmed === '') continue;
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

// 判断 id(或含 id 的 chat 对象)是否属于任一主群(GROUP_ID_SET)。
// 集合为空时恒 false(配置层保证解析后非空才会运行,此处仅为防御)。
function isMainGroup(idOrChat) {
	if (idOrChat === undefined || idOrChat === null) return false;
	const id = typeof idOrChat === 'object' ? idOrChat?.id : idOrChat;
	if (id === undefined || id === null) return false;
	return GROUP_ID_SET.includes(String(id));
}

// 系统后台通知广播到所有主群(如私聊自助解封后的处理结果上报、GKY 二次审核上报):
// for-of GROUP_ID_SET 逐个 sendTelegramMessage;单群失败仅记日志,不抛错、不中断后续群。
async function broadcastToMainGroups(env, text, replyMarkup, replyToMessageId) {
	const sentChatIds = [];
	for (const chatId of GROUP_ID_SET) {
		try {
			await sendTelegramMessage(chatId, text, replyMarkup, replyToMessageId);
			sentChatIds.push(chatId);
		} catch (error) {
			console.error(`[广播] 向主群 ${chatId} 发送系统通知失败(不中断后续主群):`, error.message);
		}
	}
	return sentChatIds;
}

// 查询某用户在指定群的 getChatMember 原始结果(取代单群固定 GROUP_ID 的 checkUserStatus)。
// 与旧 checkUserStatus 语义一致:HTTP 非 2xx / result.ok=false 时抛错,由调用方决定降级策略。
async function checkUserStatusInChat(chatId, userId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember`;
	const body = {
		chat_id: chatId,
		user_id: userId
	};

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	const result = await response.json();

	if (!response.ok) {
		throw new Error(`HTTP error! status: ${response.status}, body: ${JSON.stringify(result)}`);
	}

	return result;
}

// 检查用户是否助推过指定群(getUserChatBoosts 需要机器人是该群管理员;失败返回 false,不抛错)
async function checkIfUserBoostedInChat(chatId, userId) {
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getUserChatBoosts`;
		const body = {
			chat_id: chatId,
			user_id: userId
		};

		console.log(`[/ad] getUserChatBoosts 请求: chat_id=${chatId}, user_id=${userId}`);

		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});

		const result = await response.json();
		console.log(`[/ad] getUserChatBoosts 响应: HTTP=${response.status}, ok=${result.ok}, result=${JSON.stringify(result.result)}`);

		if (!response.ok || !result.ok) {
			console.error('[/ad] getUserChatBoosts 失败:', JSON.stringify(result));
			return false;
		}

		const boostCount = Array.isArray(result.result?.boosts) ? result.result.boosts.length : 0;
		console.log(`[/ad] 用户 ${userId} 当前有效助推数: ${boostCount}`);
		return boostCount > 0;
	} catch (error) {
		console.error('[/ad] 检查用户助推状态时出错:', error.message, error.stack);
		return false;
	}
}

// 任一主群管理员名单缓存(按主群 chatId 缓存,每主群 60s TTL):
// getChatAdministrators(chat_id=各主群)取 creator/administrator 的 user.id 入 Set;
// 成本 = 每主群每 60s 1 次 Telegram API,与用户/消息数量无关(防 API 配额放大)。
// 失效 = 纯 TTL;获取失败 → 按空名单 + 记日志降级(fail-closed:该群视为无管理员,不抛错中断)。
const MAIN_GROUP_ADMIN_CACHE_TTL_MS = 60000;
const mainGroupAdminCache = new Map(); // chatId(string) -> { admins:Set<string>, fetchedAt:number }
async function getMainGroupAdminSet(chatId) {
	const key = String(chatId);
	const now = Date.now();
	const cached = mainGroupAdminCache.get(key);
	if (cached && (now - cached.fetchedAt) < MAIN_GROUP_ADMIN_CACHE_TTL_MS) {
		return cached.admins;
	}
	const admins = new Set();
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChatAdministrators`;
		const body = { chat_id: chatId };
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (response.ok && result.ok && Array.isArray(result.result)) {
			for (const admin of result.result) {
				const uid = admin?.user?.id;
				if (uid === undefined || uid === null) continue;
				if (admin.status === 'creator' || admin.status === 'administrator') {
					admins.add(String(uid));
				}
			}
		} else {
			// 获取失败 → 空名单 + 记日志降级(fail-closed,不抛错中断)
			console.error(`[管理员判定] 获取主群 ${chatId} 管理员名单失败(按空名单降级): HTTP=${response.status}, body=${JSON.stringify(result)}`);
		}
	} catch (error) {
		console.error(`[管理员判定] 获取主群 ${chatId} 管理员名单异常(按空名单降级):`, error.message);
	}
	mainGroupAdminCache.set(key, { admins, fetchedAt: now });
	return admins;
}

// 用户是否为任一主群的群主/管理员(遍历 GROUP_ID_SET 各取名单 Set.has)。
async function checkIfUserIsAdminInAnyMainGroup(userId) {
	const tgid = String(userId);
	for (const chatId of GROUP_ID_SET) {
		const admins = await getMainGroupAdminSet(chatId);
		if (admins.has(tgid)) return true;
	}
	return false;
}

// 用户是否为"指定主群"(chatId 必须属于 GROUP_ID_SET)的群主/管理员(多主群越权修复辅助):
// 复用 getMainGroupAdminSet(chatId)(每主群 60s 的 getChatAdministrators 名单缓存,
// 与 checkIfUserIsAdminInAnyMainGroup 同源同语义,不放大 Telegram API 配额)。
// 返回 Set<string>,判定用 .has(String(userId));获取失败按空名单降级(恒 false,不抛错)。
// 注意:调用方须保证 chatId 是主群;对非主群调用语义未定义(按空名单返回 false)。
async function checkIfUserIsAdminInMainGroup(userId, chatId) {
	const admins = await getMainGroupAdminSet(chatId);
	return admins.has(String(userId));
}

// 指令执行鉴权统一分流(多主群越权修复,2026-09):
// 语义与产品鉴权规则一致:
//   - 私聊(message.chat.type==='private')→ 允许"任一主群(A 或 B)"的管理员执行(规则 1);
//   - 任一主群群内 → 仅允许"该主群自身"的管理员执行(规则 2),各主群管理员权限相互隔离(规则 3);
//   - 其它群 / 异常场景 → 一律 false(不可达指令由调用方既有守卫先行拦截,不抛错)。
// 主群群内判定复用 getMainGroupAdminSet(chatId)(60s 名单缓存),不放大 Telegram API 配额。
async function checkCommandAdmin(userId, message) {
	if (!message || !message.chat) return false;
	const chat = message.chat;
	if (chat.type === 'private') {
		return await checkIfUserIsAdminInAnyMainGroup(userId);
	}
	if (isMainGroup(chat.id)) {
		return await checkIfUserIsAdminInMainGroup(userId, chat.id);
	}
	return false;
}

// 群组信息实例级缓存(按 chatId):title 取群名,username 带 @ 前缀(与既有 getGroupInfo 格式一致)。
// 获取失败回退默认文案(与旧行为一致:不因 getChat 失败阻断业务流程)。
// 返回对象新增 fromFallback 标志:true=API 失败使用默认文案;false=真实获取。调用方按需决定是否回退到 chatId(多主群场景避免都显示同一个 'CM技术交流群')。
// publicUsername(2026-09-04 新增):不带 @ 前缀的真实 username(API 返回 result.result.username);无 username 或 fallback 时为 null。
// 用于群组链接渲染(<a href="https://t.me/<publicUsername>">群名</a>),区分"真实有 username"vs"私有群/API 失败"。
const groupInfoCache = new Map(); // chatId(string) -> { chatId, title, username, publicUsername, fromFallback }
async function getChatInfoCached(chatId) {
	const key = String(chatId);
	if (groupInfoCache.has(key)) {
		return groupInfoCache.get(key);
	}
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChat`;
		const body = { chat_id: chatId };
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (response.ok && result.ok && result.result) {
			const info = {
				chatId: key,
				title: result.result.title || 'CM技术交流群',
				username: result.result.username ? `@${result.result.username}` : '@CMLiussss',
				publicUsername: result.result.username || null,
				fromFallback: !result.result.title
			};
			groupInfoCache.set(key, info);
			return info;
		}
		console.error('获取群组信息失败:', result);
	} catch (error) {
		console.error('获取群组信息时出错:', error.message);
	}
	const fallback = { chatId: key, title: 'CM技术交流群', username: '@CMLiussss', publicUsername: null, fromFallback: true };
	groupInfoCache.set(key, fallback);
	return fallback;
}

// 获取群组信息(默认首个主群;兼容旧调用方无参;返回 { title, username })
async function getGroupInfo(chatId) {
	const target = chatId === undefined || chatId === null ? (GROUP_ID_SET[0] ?? GROUP_ID) : chatId;
	if (target === undefined || target === null) {
		return { title: 'CM技术交流群', username: '@CMLiussss' };
	}
	return await getChatInfoCached(target);
}

// 列出全部主群信息(私聊 DM 文案 / 多群提示用):逐主群 getChat → [{chatId,title,username}]
async function listMainGroupInfos(env) {
	const infos = [];
	for (const chatId of GROUP_ID_SET) {
		infos.push(await getChatInfoCached(chatId));
	}
	return infos;
}

// 把主群列表渲染为可读文案:单群返回 `@username`,多群返回 `@a、@b、@c`;失败回退 chatId。
function formatMainGroupsHint(infos) {
	if (!Array.isArray(infos) || infos.length === 0) return '';
	const parts = infos.map((info) => info?.username || (info?.chatId ? `<code>${escapeHtml(info.chatId)}</code>` : ''));
	return parts.filter(Boolean).join('、');
}

// 把主群列表渲染为自我介绍中的群名串:多群返回 "群名1、群名2"(顿号分隔)。
// 用法:与 formatMainGroupsHint 区分——前者面向"点击返回群组"的入口链接(@username),后者面向"我是哪个群的机器人"自我介绍。
// 链接规则(2026-09-04 用户反馈):群名本身做成链接,点击跳转到群组;
//   - 公开群(API 返回真实 publicUsername):<a href="https://t.me/<username>">群名</a>;
//   - 私有群或 fallback(无 username):群名 + chatId 一起用 <code>(chatId)</code> 包裹,方便点击复制群 ID 后到 Telegram 搜索。
function formatMainGroupsNamesHint(infos) {
	if (!Array.isArray(infos) || infos.length === 0) return '主群';
	const parts = [];
	for (const info of infos) {
		const title = info?.title;
		if (!title) continue;
		const safeTitle = escapeHtml(title);
		const publicUsername = info?.publicUsername;
		if (publicUsername) {
			parts.push(`<a href="https://t.me/${escapeHtml(publicUsername)}">${safeTitle}</a>`);
		} else if (info?.chatId) {
			parts.push(`${safeTitle}<code>(${escapeHtml(info.chatId)})</code>`);
		} else {
			parts.push(safeTitle);
		}
	}
	if (parts.length === 0) return '主群';
	return parts.join('、');
}

// 恢复单个主群中用户的群内状态(查状态 → 解封/解禁 → 状态回写"健康"),返回动作/失败明细。
// 状态语义与旧单群 restoreUserInManagedGroup 完全一致(kicked/restricted/left/member/admin 分支)。
// 返回 { chatId, actions, failures, noops }:
//   - actions:  真实执行过的恢复动作(如解除封禁/恢复权限),有副作用;
//   - noops:    信息性条目(left/member/admin 等无需调整的状态说明),无副作用;
//   - failures: 执行失败的明细。
// 区分 actions 与 noops 的原因(2026-09-04 用户反馈):主群广播不应出现"无事发生"的群
// (如"用户当前不在群内，且未处于封禁状态"),该说明只保留给用户本人的私聊明细。
async function restoreUserInSingleMainGroup(chatId, userId, env) {
	const actions = [];
	const failures = [];
	const noops = [];
	let status = null;
	let isMember = null;

	try {
		const statusResult = await checkUserStatusInChat(chatId, userId);
		status = statusResult.result?.status || null;
		isMember = statusResult.result?.is_member;
	} catch (error) {
		console.error(`查询主群 ${chatId} 群内状态失败:`, error.message);
	}

	if (status === 'kicked' || !status) {
		try {
			await unbanUserInChat(chatId, userId);
			actions.push(`已解除群封禁`);
			await markUserGroupStatus(env, userId, GROUP_MEMBER_STATUS.HEALTHY, chatId);
		} catch (error) {
			console.error('群内解除封禁失败:', error.message);
			failures.push(`解除封禁失败: ${escapeHtml(error.message)}`);
		}
	}

	if (status === 'restricted' && isMember !== false) {
		try {
			await restrictUserInChat(chatId, userId);
			actions.push(`已恢复发言权限`);
			await markUserGroupStatus(env, userId, GROUP_MEMBER_STATUS.HEALTHY, chatId);
		} catch (error) {
			console.error('群内恢复权限失败:', error.message);
			failures.push(`恢复发言权限失败: ${escapeHtml(error.message)}`);
		}
	}

	if (status === 'left') {
		noops.push(`用户当前不在群内，且未处于封禁状态`);
	}

	if (status === 'member') {
		noops.push(`用户当前未被封禁或禁言`);
	}

	if (status === 'administrator' || status === 'creator') {
		noops.push(`用户是群管理员，未调整群权限`);
	}

	if (status === 'restricted' && isMember === false) {
		try {
			await unbanUserInChat(chatId, userId);
			actions.push(`已解除群封禁`);
			await markUserGroupStatus(env, userId, GROUP_MEMBER_STATUS.HEALTHY, chatId);
		} catch (error) {
			console.error('群内解除封禁失败:', error.message);
			failures.push(`解除封禁失败: ${escapeHtml(error.message)}`);
		}
	}

	if (!status) {
		try {
			await restrictUserInChat(chatId, userId);
			actions.push(`已尝试恢复发言权限`);
			await markUserGroupStatus(env, userId, GROUP_MEMBER_STATUS.HEALTHY, chatId);
		} catch (error) {
			console.error('群内恢复权限失败:', error.message);
			failures.push(`恢复发言权限失败: ${escapeHtml(error.message)}`);
		}
	}

	return { chatId: String(chatId), actions, failures, noops };
}

// 恢复用户在全部主群的状态(unban 解封 / restrict 解除禁言):逐主群处理 + 聚合文案。
// 返回 { success, notifyMainGroups, message, broadcastPerGroup }:
//   - notifyMainGroups: 是否存在任一主群需要广播(该群有真实动作或失败);
//     纯信息性条目(用户不在群/本就是成员/是管理员,无任何副作用)不触发广播(2026-09-04 用户反馈)。
//   - message:          全量明细(✅ 动作 + ℹ️ 信息 + ⚠️ 失败),面向用户本人私聊 DM / /unban 操作反馈;
//   - broadcastPerGroup:按群定制的广播文案 [{ chatId, text }]——各主群只收本群相关的
//     ✅ 动作行/⚠️ 失败行,不夹带其他主群的操作(2026-09-04 用户反馈:"不应把隔壁群的操作汇报到当前群组");
//     无动作且无失败的群不出现在数组中(该群无事发生,不打扰)。标题行由调用方按需添加。
// 群名显示通过 getChatInfoCached 复用永久缓存(0 额外请求);fallback 场景回退 chatId 避免多主群同显示。
//
// 多主群文案格式:每个主群独立一行(以 '\n' 分隔,不再是 ';'),成功/信息/失败分别用 ✅/ℹ️/⚠️ 前缀区分;
// 整个 message 渲染后是从上到下逐主群罗列的视觉结构。
// 行内不再写 "主群" 前缀,因为消息本身是由"自助解封主群广播"调用方触发,
// 受众是各主群管理员,语义上下文已明确是"各主群处理结果",前缀显得冗余(用户反馈)。
//
// 用户标识(tgid @ 链接)由外层调用方负责展示一次,message 本身不再内嵌:
//   - 自助解封主群广播:首行 "用户 <a>X</a> 已通过自助解封" 已含;
//   - /unban 管理员操作:removeFromBlacklist 返回文案已含用户(notFound 也补了);
//   - 私聊 DM 结果:收件人即用户本人,/start 欢迎语已展示其 ID。
// 避免同一消息里用户 TGID 重复汇报(用户反馈:两次汇报多余)。
async function restoreUserInAllMainGroups(userId, env) {
	const allActions = [];
	const allFailures = [];
	const allNoops = [];
	const broadcastPerGroup = [];
	for (const chatId of GROUP_ID_SET) {
		const result = await restoreUserInSingleMainGroup(chatId, userId, env);
		const info = await getChatInfoCached(chatId);
		// 群名渲染(2026-09-04 用户定版:群名一律带链接):
		//   - 非 fallback 且有公开 username → <a href="https://t.me/xxx">群名</a>;
		//   - 非 fallback 无 username(私有群) → 转义后的纯群名(私有群无公开链接可跳);
		//   - fallback(API 失败) → 沿用旧规回退 chatId,避免多主群都显示同一个默认群名。
		let label = result.chatId;
		if (info && !info.fromFallback && info.title) {
			label = info.publicUsername
				? `<a href="https://t.me/${escapeHtml(info.publicUsername)}">${escapeHtml(info.title)}</a>`
				: `${escapeHtml(info.title)}<code>(${escapeHtml(result.chatId)})</code>`;
		}
		const groupLines = [];
		if (result.actions.length > 0) {
			const line = `✅ ${label}: ${result.actions.join('，')}`;
			allActions.push(line);
			groupLines.push(line);
		}
		if (result.failures.length > 0) {
			const line = `⚠️ ${label}: ${result.failures.join('；')}`;
			allFailures.push(line);
			groupLines.push(line);
		}
		if (result.noops.length > 0) {
			allNoops.push(`ℹ️ ${label}: ${result.noops.join('，')}`);
		}
		// 该群有真实动作或失败 → 该群需要收到广播(只含本群明细);纯信息性条目不打扰该群。
		if (groupLines.length > 0) {
			broadcastPerGroup.push({ chatId: String(chatId), text: groupLines.join('\n') });
		}
	}

	if (allFailures.length > 0 && allActions.length === 0) {
		return {
			success: false,
			notifyMainGroups: broadcastPerGroup.length > 0,
			message: `⚠️ 群内解封禁失败：\n${[...allNoops, ...allFailures].join('\n')}`,
			broadcastPerGroup
		};
	}
	if (allFailures.length > 0) {
		return {
			success: false,
			notifyMainGroups: broadcastPerGroup.length > 0,
			message: `⚠️ 部分主群处理成功，但仍有失败：\n${[...allActions, ...allNoops, ...allFailures].join('\n')}`,
			broadcastPerGroup
		};
	}
	if (allActions.length === 0) {
		// 全部主群均无真实动作(可能全是信息性条目):不向主群广播,
		// DM 保留 "无需调整" 结论 + 各群状态说明,让用户本人知道各群情况。
		return {
			success: true,
			notifyMainGroups: false,
			message: allNoops.length > 0
				? `✅ 已确认全部主群权限无需调整\n${allNoops.join('\n')}`
				: '✅ 已确认全部主群权限无需调整',
			broadcastPerGroup
		};
	}
	return {
		success: true,
		notifyMainGroups: broadcastPerGroup.length > 0,
		message: [...allActions, ...allNoops].join('\n'),
		broadcastPerGroup
	};
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		AD_VOTE_THRESHOLD = parseInt(env.AD_VOTE_THRESHOLD) || AD_VOTE_THRESHOLD;
		AD_GROUP_RULES = String(env.AD_GROUP_RULES || '').trim() || AD_GROUP_RULES;
		// 新人入群关键词拦截(仅主群):env 覆盖 → 编译正则;空配置用默认规则,
		// 编译失败回退默认规则再试,仍失败则置 null(本功能禁用),全程不抛错。
		JOIN_BAN_KEYWORD_PATTERN = String(env.JOIN_BAN_KEYWORD_PATTERN || '').trim() || JOIN_BAN_KEYWORD_DEFAULT_PATTERN;
		joinBanKeywordRegex = resolveJoinBanKeywordRegex(JOIN_BAN_KEYWORD_PATTERN);
		AD_AI_MODELS = resolveAdAiModels(env.AD_AI_MODEL); // 整体替换模型列表(逗号分隔/JSON 数组/单模型;空回退内置默认)
		AD_AI_TIMEOUT_MS = parseInt(env.AD_AI_TIMEOUT_MS) || AD_AI_TIMEOUT_MS;
		TG_API_ID = env.TG_API_ID || TG_API_ID, TG_API_HASH = env.TG_API_HASH || TG_API_HASH;
		const path = url.pathname.slice(1); // 移除开头的斜杠
		let TOKEN;

		try {
			const config = loadRequiredConfig(env);
			TOKEN = config.TOKEN;
			BOT_TOKEN = config.BOT_TOKEN;
			GROUP_ID = config.GROUP_ID; // 原始配置串(日志/兼容别名)
			GROUP_ID_SET = config.GROUP_ID_SET; // 权威主群集合
		} catch (error) {
			return jsonResponse({
				success: false,
				error: error.message
			}, 500);
		}

		// 数据库模式:首个请求惰性建表 + 执行 KV→D1 自动迁移(幂等;无 D1 绑定跳过,自动回退 KV)
		await ensureDbReady(env);

		if (url.pathname === "/banlist" && url.searchParams.has('tgid') && url.searchParams.get('tgid') != '') {
			const tgid = url.searchParams.get('tgid');
			const banlist = await handleBanlist(tgid);
			return new Response(banlist, {
				headers: { 'Content-Type': 'application/json; charset=UTF-8' }
			});;
		} else if (request.method === 'POST') {
			// 如果是 Telegram Webhook 请求
			if (path === '') {
				const update = await request.json();
				console.log('[Telegram更新] 收到更新:', JSON.stringify({
					更新ID: update.update_id,
					包含字段: Object.keys(update),
					有普通消息: Boolean(update.message),
					是否新成员入群消息: Array.isArray(update.message?.new_chat_members),
					新成员数量: update.message?.new_chat_members?.length || 0,
					有编辑消息: Boolean(update.edited_message),
					有频道消息: Boolean(update.channel_post),
					有消息反应: Boolean(update.message_reaction),
					有成员状态变化: Boolean(update.chat_member)
				}));
				// 进群事件观测日志:确认 bot 是否收到入群通知。只要收到含 new_chat_members 的更新就输出,
				// 早于一切业务分支(主群/非主群/建档/查杀),专用于诊断"新人进群但 bot 无反应"类问题。
				if (Array.isArray(update.message?.new_chat_members) && update.message.new_chat_members.length > 0) {
					const membersBrief = update.message.new_chat_members
						.map((m) => `${m?.id ?? '?'}(${m?.first_name || ''}${m?.username ? '@' + m.username : ''}${m?.is_bot ? ',bot' : ''})`)
						.join(', ');
					console.log(`[进群消息] 收到入群事件: 群="${update.message.chat?.title || ''}"(${update.message.chat?.id}), 新成员 ${update.message.new_chat_members.length} 人: ${membersBrief}`);
				}

				// 处理消息
				if (update.message) {
					// 数据库版:对所有收到消息的 tgid 记录活动(资料快照/最后对话时间/活跃群组/消息计数)。
					// 返回值 { speakCount, isGroupChat }:群聊时为"本群自增后的发言次数"(新人关键词拦截依赖它),
					// 私聊/无 DB/异常时为 { speakCount: 0, isGroupChat: false };该函数永不抛错。
					const activityInfo = await recordUserActivity(update.message, env);
					await handleMessage(update.message, env, ctx, activityInfo);
				} else if (update.callback_query) {
					// 依次尝试:入群关键词处罚按钮(jkb:)→ 联网查杀按钮(cmk:)→ /ad 投票回调(adv:)
					let consumed = await handleJoinKeywordCallbackQuery(update.callback_query, env);
					if (!consumed) {
						consumed = await handleNetworkKillCallbackQuery(update.callback_query, env);
					}
					if (!consumed) {
						await handleAdCallbackQuery(update.callback_query, env);
					}
				} else if (update.chat_member) {
					// 成员状态变化(Bot API 7.2+,需 allowed_updates 订阅 chat_member):大群/隐藏成员列表等场景下
					// Telegram 可能不发送 new_chat_members 服务消息,本分支把"新人进群"可靠接回既有入群处理链。
					await handleChatMemberUpdate(update.chat_member, env);
				} else {
					console.log('[Telegram更新] 跳过：update.message、update.callback_query 和 update.chat_member 都为空，当前代码只处理普通消息、投票回调与成员变化。');
				}

				return new Response('OK');
			} else if (path === TOKEN) {
				// 处理初始化命令
				return await handleInitialization(request);
			}
		} else if (request.method === 'GET' && path === TOKEN) {
			// 处理 GET 初始化请求
			return await handleInitialization(request);
		}

		return new Response('Method Not Allowed', { status: 405 });
	},

	async scheduled(event, env, ctx) {
		// cron 触发为全新实例:BOT_TOKEN 等模块级全局必须先重新初始化(deleteMessage 依赖 BOT_TOKEN),
		// 否则清扫会以空 token 调用 TG API 而静默失败;此处初始化失败直接放弃本轮,等下次 cron 重试。
		try {
			const config = loadRequiredConfig(env);
			BOT_TOKEN = config.BOT_TOKEN;
		} catch (error) {
			console.error('[自动删除] 定时任务配置加载失败:', error.message);
			return;
		}
		await runNoticeAutoDeleteSweep(env);
	}
};

function loadRequiredConfig(env) {
	const requiredEnvVars = ['TOKEN', 'BOT_TOKEN', 'GROUP_ID'];
	const missing = requiredEnvVars.filter((name) => {
		const value = env?.[name];
		return value === undefined || value === null || String(value).trim() === '';
	});

	if (missing.length > 0) {
		throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
	}

	const rawGroupId = String(env.GROUP_ID).trim();
	// 解析多主群集合:空集合(如纯逗号/空白输入)→ 与缺失 GROUP_ID 同等拒绝,启动即报错。
	const groupIdSet = parseGroupIdSet(rawGroupId);
	if (groupIdSet.length === 0) {
		throw new Error('Invalid required environment variable: GROUP_ID (至少配置一个主群 chatId,多个用英文逗号分隔)');
	}

	return {
		TOKEN: String(env.TOKEN).trim(),
		BOT_TOKEN: String(env.BOT_TOKEN).trim(),
		GROUP_ID: rawGroupId,
		GROUP_ID_SET: groupIdSet
	};
}

// 处理初始化命令
function jsonResponse(data, status = 200) {
	return new Response(JSON.stringify(data, null, 2), {
		status,
		headers: { 'Content-Type': 'application/json; charset=UTF-8' }
	});
}

async function handleInitialization(request) {
	try {
		// 设置 Webhook
		const webhookUrl = new URL(request.url);
		webhookUrl.pathname = '/';

		const setWebhookUrl = `https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`;
		// allowed_updates 说明:chat_member(Bot API 7.2+)为成员状态变化事件——大群/隐藏成员列表等场景下
		// Telegram 可能不发送 new_chat_members 服务消息,必须订阅 chat_member 才能可靠捕获"新人进群"。
		const setWebhookBody = {
			url: webhookUrl.toString(),
			allowed_updates: ['message', 'callback_query', 'chat_member']
		};

		const response = await fetch(setWebhookUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(setWebhookBody)
		});

		if (!response.ok) {
			const result = await response.json();
			return jsonResponse({
				成功: false,
				消息: 'Webhook 设置失败',
				Webhook: {
					目标地址: webhookUrl.toString(),
					允许更新类型: setWebhookBody.allowed_updates,
					HTTP状态码: response.status,
					Telegram返回: result
				}
			}, 500);
		}

		// 设置机器人命令
		const setCommandsUrl = `https://api.telegram.org/bot${BOT_TOKEN}/setMyCommands`;
		const setCommandsBody = {
			commands: [
				{ command: "unban", description: "开始自助解封" },
				{ command: "ban", description: "添加用户到黑名单 (管理员)" },
				{ command: "spam", description: "回复消息添加用户到黑名单 (管理员)" },
				{ command: "check", description: "查询用户封禁状态 (管理员)" }
			]
		};

		const commandsResponse = await fetch(setCommandsUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(setCommandsBody)
		});

		if (commandsResponse.ok) {
			return jsonResponse({
				成功: true,
				消息: 'Webhook 和命令设置成功',
				Webhook: {
					已设置: true,
					目标地址: webhookUrl.toString(),
					允许更新类型: setWebhookBody.allowed_updates
				},
				命令: {
					已设置: true
				}
			});
		} else {
			const result = await commandsResponse.json();
			return jsonResponse({
				成功: false,
				消息: '命令设置失败',
				Webhook: {
					已设置: true,
					目标地址: webhookUrl.toString(),
					允许更新类型: setWebhookBody.allowed_updates
				},
				命令: {
					已设置: false,
					HTTP状态码: commandsResponse.status,
					Telegram返回: result
				}
			}, 500);
		}
	} catch (error) {
		return jsonResponse({
			成功: false,
			消息: '内部服务器错误',
			错误: error.message
		}, 500);
	}
}

// 黑名单写入后调用,立即失效本实例缓存,保证封禁/解封即时生效
function invalidateBlacklistCache() {
	blacklistCache = { data: null, fetchedAt: 0 };
}

// 检查用户是否在黑名单中
async function checkBlacklist(userId, env) {
	// D1 优先:绑定数据库后走 DB 层(含 5s 实例级缓存);未绑定则回退 KV
	if (isDbReady(env)) {
		return await dbCheckBlacklist(env, userId);
	}

	// 检查是否绑定了 KV 空间
	if (!env.KV) {
		return { isBlacklisted: false, message: null };
	}

	const now = Date.now();
	// 实例级内存缓存命中:TTL 内直接复用,不读 KV
	const cacheValid = blacklistCache.data !== null && (now - blacklistCache.fetchedAt) < BLACKLIST_CACHE_TTL_MS;
	if (cacheValid) {
		if (blacklistCache.data.includes(userId.toString()) || blacklistCache.data.includes(userId)) {
			return {
				isBlacklisted: true,
				message: '❌ 您的TGID在联网黑名单中，请自行联系管理员解封。'
			};
		}
		return { isBlacklisted: false, message: null };
	}

	try {
		// 读取黑名单
		let blacklist = await env.KV.get('blacklist', { type: 'json' });

		// 如果黑名单不存在，初始化为空数组
		if (!blacklist || !Array.isArray(blacklist)) {
			blacklist = [];
			await env.KV.put('blacklist', JSON.stringify(blacklist));
		}

		// 读取成功,更新实例级缓存(fetchedAt=now,后续 TTL 内直接命中)
		blacklistCache = { data: blacklist, fetchedAt: now };

		// 检查用户 ID 是否在黑名单中
		if (blacklist.includes(userId.toString()) || blacklist.includes(userId)) {
			return {
				isBlacklisted: true,
				message: '❌ 您的TGID在联网黑名单中，请自行联系管理员解封。'
			};
		}

		return { isBlacklisted: false, message: null };
	} catch (error) {
		console.error('检查黑名单时出错:', error);
		// 如果出错，不阻止用户操作(缓存保持不变,不写入坏数据;旧缓存若仍在 TTL 内可继续降级使用)
		return { isBlacklisted: false, message: null };
	}
}

// 添加用户到黑名单
// source: 封禁来源,用于记录黑名单原因 → 'ad'=举报投票通过 / 'spam'=管理员 /spam / 'ban'=管理员 /ban
// operatorId: 处理人 tgid(溯源),/ad 传举报发起人,/spam、/ban 传操作管理员
async function addToBlacklist(userId, env, source = 'ban', operatorId) {
	// D1 优先:绑定数据库后走 DB 层;未绑定则回退 KV
	if (isDbReady(env)) {
		return await dbAddToBlacklist(env, userId, source, operatorId);
	}

	if (!env.KV) {
		return { success: false, message: '❌ 未绑定KV存储空间' };
	}

	try {
		// 读取黑名单
		let blacklist = await env.KV.get('blacklist', { type: 'json' });

		// 如果黑名单不存在，初始化为空数组
		if (!blacklist || !Array.isArray(blacklist)) {
			blacklist = [];
		}

		const userIdStr = userId.toString();

		// 检查是否已在黑名单中
		if (blacklist.includes(userIdStr) || blacklist.includes(userId)) {
			return { success: false, alreadyExists: true, message: '⚠️ 该用户已在联网黑名单中' };
		}

		// 添加到黑名单
		blacklist.push(userIdStr);
		await env.KV.put('blacklist', JSON.stringify(blacklist));
		invalidateBlacklistCache(); // 黑名单已写入,立即失效实例级缓存,保证封禁即时生效

		return { success: true, message: `✅ 已将用户 <code>${userId}</code> 添加到联网黑名单` };
	} catch (error) {
		console.error('添加黑名单时出错:', error);
		return { success: false, message: '❌ 添加黑名单失败: ' + error.message };
	}
}

// 从黑名单中移除用户
// operatorId: 处理人 tgid(溯源),/unban 传操作管理员;自助解封传用户本人
async function removeFromBlacklist(userId, env, operatorId) {
	// D1 优先:绑定数据库后走 DB 层;未绑定则回退 KV
	if (isDbReady(env)) {
		return await dbRemoveFromBlacklist(env, userId, operatorId);
	}

	if (!env.KV) {
		return { success: false, message: '❌ 未绑定KV存储空间' };
	}

	try {
		// 读取黑名单
		let blacklist = await env.KV.get('blacklist', { type: 'json' });

		// 如果黑名单不存在，初始化为空数组
		if (!blacklist || !Array.isArray(blacklist)) {
			blacklist = [];
		}

		const userIdStr = userId.toString();
		const originalLength = blacklist.length;

		// 移除用户ID（同时处理字符串和数字类型）
		blacklist = blacklist.filter(id => id != userIdStr && id != userId);

		// 检查是否有移除
		if (blacklist.length === originalLength) {
			return { success: false, notFound: true, message: `⚠️ 用户 <code>${userIdStr}</code> 不在联网黑名单中` };
		}

		// 保存更新后的黑名单
		await env.KV.put('blacklist', JSON.stringify(blacklist));
		invalidateBlacklistCache(); // 黑名单已写入,立即失效实例级缓存,保证解封即时生效

		return { success: true, message: `✅ 已将用户 <code>${userId}</code> 从联网黑名单中移除` };
	} catch (error) {
		console.error('移除黑名单时出错:', error);
		return { success: false, message: '❌ 移除黑名单失败: ' + error.message };
	}
}

function isSpamCommand(text) {
	if (!text) {
		return false;
	}

	const trimmedText = text.trim();
	// 接受 /spam 和 /spam@任意机器人用户名，不限定必须 @ 当前机器人。
	return /^\/spam(?:@[^\s]+)?(?:\s|$)/i.test(trimmedText);
}

function parseCommand(text, command) {
	if (!text) {
		return null;
	}

	const trimmedText = text.trim();
	const match = trimmedText.match(new RegExp(`^\\/${command}(?:@[^\\s]+)?(?:\\s+([\\s\\S]*))?$`, 'i'));
	if (!match) {
		return null;
	}

	const args = (match[1] || '').trim();
	return {
		args,
		firstArg: args.split(/\s+/)[0] || ''
	};
}

// 是否"被管理消息":消息发生在任一主群(GROUP_ID_SET)。
// 函数名保留(外部 QA 源码锚点依赖);判断来源已从单一 GROUP_ID 改为多主群集合语义。
function isManagedGroupMessage(message) {
	return isMainGroup(message?.chat?.id);
}

function isPrivateOrManagedGroup(message) {
	return message.chat.type === 'private' || isManagedGroupMessage(message);
}

function getCommandTargetUserId(command, message) {
	if (command.firstArg) {
		return command.firstArg;
	}

	// 群聊(含主群(任一)与其他群)支持回复取目标用户;私聊无回复目标返回空
	if (!message.chat || (message.chat.type !== 'group' && message.chat.type !== 'supergroup')) {
		return '';
	}

	const repliedUserId = message.reply_to_message?.from?.id;
	return repliedUserId ? repliedUserId.toString() : '';
}

// 业务层辅助:成功执行群内操作后,同步标记该用户在指定群(chatId)的状态(仅 DB 模式生效)。
// 传入的 status 必须是 GROUP_MEMBER_STATUS 四态之一;chatId 必传(标记发生在哪个群就写哪个群);
// 标记失败仅记日志,不阻塞主流程。
async function markUserGroupStatus(env, userId, status, chatId) {
	if (!isDbReady(env)) return;
	if (chatId === undefined || chatId === null) return;
	try {
		await dbSetUserGroupStatus(env, userId, chatId, status);
	} catch (error) {
		console.error('[DB] 标记群状态失败:', error.message);
	}
}

// ---- 新人入群关键词拦截(仅主群,2026-10 新增) ----
// 语义:新人在主群"入群后的前 2 条消息"里说出风险关键词(默认:单字数字 / 打招呼话术 / 典型广告模板)→ 自动禁言,
// 并提示用户私聊发送完整解封口令(自助解封链路既有,不在此重复实现)。
// 默认关键词正则:env.JOIN_BAN_KEYWORD_PATTERN 可覆盖(与 AD_GROUP_RULES 的覆盖方式一致);
// 配置为空/全空白 → 用默认;正则编译失败 → 回退默认再试;再失败 → 禁用本功能并 console.error(绝不抛错)。
const JOIN_BAN_KEYWORD_DEFAULT_PATTERN = '^(1|2|3|4|5|6|7|8|9|0|在吗|大家好|嗨|hello|大家好呀|哈喽|.*十年资深程序员.*)$';
// 入群时间守卫:仅"入群不超过该秒数"的用户参与判定(默认 7 天)。
// 原因:升级后存量老用户的 speakCount 一律从 0 起算,若只判断"发言次数 <= 2",老用户说一句"在吗"就会被误封;
//       加入"入群时间在本窗口内"的守卫后,本功能只对新人生效(joinedAt === 0 未知 → 不触发,宁放不误)。
const JOIN_BAN_KEYWORD_MAX_JOIN_AGE_SECONDS = 7 * 24 * 60 * 60;
// 实际生效的关键词正则字符串(fetch 阶段按 env 覆盖;保留字符串便于日志排查)
let JOIN_BAN_KEYWORD_PATTERN = JOIN_BAN_KEYWORD_DEFAULT_PATTERN;
// 编译后的正则(无 /g 标志,test 无状态);null = 未编译或编译失败,本功能禁用
let joinBanKeywordRegex = null;
// 命中处罚的群内提示文案(reply 到触发的那条消息)。
// 2026-11 调整:文案不再内嵌完整解封口令,改为"私聊我自助解封"的泛指表述——
//   普通成员可通过私聊自助解封链路自行处理,群内管理员也可直接点下方操作按钮一键处置;
//   文案未承诺"发 /unban 即可解封",与私聊 /unban 仅回欢迎词的实际行为不冲突。
const JOIN_BAN_KEYWORD_NOTICE = '🚫 <b>疑似广告账号，已自动禁言</b>\n\n如系误判，请私聊我自助解封';
// 处罚通知下方的管理员操作按钮(callback_data 前缀 jkb:):
//   误封解封 → jkb:ok:<chatId>:<userId>   解除本群禁言 + 写回"健康"
//   永久封禁 → jkb:ban:<chatId>:<userId>  删除违规消息 + 踢出 + 写入联网黑名单
// 仅当前主群管理员可点(回调内以 checkIfUserIsAdminInChat 校验);点击后编辑原消息写操作人并移除按钮。
// 长度约束:Telegram callback_data 上限 64 字节,`jkb:ok:-1001234567890123:1234567890` 约 36 字节,安全。
const JOIN_BAN_BUTTON_PREFIX = 'jkb:';

// 构建处罚通知的管理员操作键盘(误封解封 / 永久封禁)
function buildJoinBanNoticeKeyboard(chatId, userId) {
	return {
		inline_keyboard: [[
			{ text: '✅ 误封解封', callback_data: `${JOIN_BAN_BUTTON_PREFIX}ok:${chatId}:${userId}` },
			{ text: '🔨 永久封禁', callback_data: `${JOIN_BAN_BUTTON_PREFIX}ban:${chatId}:${userId}` }
		]]
	};
}

// 处罚通知正文里的"被处理人"行:群内通知必须自带姓名 + TGID。
// 原因:被处理人常会自行删除违规消息,通知 reply 的原文随之变成"已删除消息",
//       管理员此后就完全无法确认被封的是谁,故通知正文必须自证身份。
// masked=false → 原名(formatUserLabel);masked=true → 脱敏名(formatBannedUserLabel,首尾保留、TGID 完整)。
// 注意:上面两个 helper 内部已对名字与 TGID 做过 escapeHtml,此处**严禁再整体 escapeHtml**(会破坏 <a>/<code>)。
// user 缺失或无 id 时退化为仅展示 TGID,绝不抛错。
function buildJoinBanTargetLine(user, userId, masked) {
	const label = masked ? formatBannedUserLabel(user) : formatUserLabel(user);
	const safeLabel = label || `(<code>${escapeHtml(String(userId == null ? '' : userId))}</code>)`;
	return `👤 <b>被处理人</b>: ${safeLabel}`;
}

// 拼装"处罚通知"的两行明细(2026-12 新增):进群时长 + 本条触发消息是入群后第几条。
// 动机:管理员只看「疑似广告账号，已自动禁言」无法判断是不是误封(新人 1 小时内说「在吗」多为误伤),
//       补上"进群多久 + 第几条消息"即可在群里直接判断,不必先去 /check 翻档案。
// 纯函数、绝不抛错;任一项无效(joinedAt<=0 / speakCount<1)→ 省略对应行,可能返回空数组(调用方按"无明细"处理)。
// 行内容全部由代码生成(数字 + 固定中文),无用户可控文本,按项目既有惯例不做 escapeHtml(否则 <b> 会被转义)。
// 口径与 /check 完全一致:入群时间行 = 📅 <b>入群时间</b>: YYYY-MM-DD HH:MM（相对时长）;
//   触发消息行 = 💬 <b>触发消息</b>: 入群后第 N 条消息(emoji 直贴、label 加粗、半角冒号+空格、相对时长置于全角括号内无空格)。
// nowSec 语义 = 相对时长的**参考时刻**(非"当前时刻"):发送态=命中当时(handleJoinBanKeyword 的 nowSec 局部量);
//   回调编辑态=通知消息自身发送时刻(callbackQuery.message.date),保证同一消息编辑前后括号内相对时长逐字一致;
//   缺失/非法(<=0、NaN、非数字)→ 回退 Date.now()(绝不产出 NaN 文案)。
function buildJoinBanDetailLines(joinedAt, speakCount, nowSec) {
	const lines = [];
	const joinedAtSec = Number.isFinite(joinedAt) && joinedAt > 0 ? joinedAt : 0;
	const nowSecSafe = Number.isFinite(nowSec) && nowSec > 0 ? nowSec : Math.floor(Date.now() / 1000);
	if (joinedAtSec > 0) {
		lines.push(`📅 <b>入群时间</b>: ${formatTimestamp(joinedAtSec).slice(0, 16)}（${formatRelativeTime(joinedAtSec, nowSecSafe)}）`);
	}
	if (Number.isInteger(speakCount) && speakCount >= 1) {
		lines.push(`💬 <b>触发消息</b>: 入群后第 ${speakCount} 条消息`);
	}
	return lines;
}

// 拼装"处罚通知"完整正文(发送时用,未脱敏):JOIN_BAN_KEYWORD_NOTICE 常量逐字保留,
// 被处理人行以独立拼接追加,避免改动常量影响其它引用点。
// detail 为可选第 3 参 { joinedAt, speakCount, nowSec }(2026-12 新增):
//   结构 = 常量 → 空行 → 被处理人行 →(若有明细)入群时间行 → 触发消息行;
//   缺省或全部无效时**只输出原有内容** → 旧 2 参调用向后兼容。
function buildJoinBanNoticeBody(user, userId, detail) {
	const lines = [JOIN_BAN_KEYWORD_NOTICE, '', buildJoinBanTargetLine(user, userId, false)];
	const detailLines = detail
		? buildJoinBanDetailLines(detail.joinedAt, detail.speakCount, detail.nowSec)
		: [];
	if (detailLines.length > 0) lines.push(...detailLines);
	return lines.join('\n');
}

// 回调场景的明细数据读取(2026-12 新增):从 DB 读回"入群时间 + 本群发言次数",供回调就地编辑后的通知保留两行明细。
// 两个读函数本身已吞掉异常并降级(0 / null),此处仍再包一层 try/catch ——
//   回调里的任何读取问题都只允许"少显示一行明细",绝不允许阻断封禁/解封处置流程,也不允许向上抛错。
// 返回值恒为对象:joinedAt(>0 有效,否则 0)/ speakCount(>=1 有效,否则 0)/ nowSec(相对时长基准时刻)。
// refSec(可选)=相对时长基准时刻:回调场景传"通知消息自身发送时刻"(callbackQuery.message.date),
//   这样编辑态与发送态括号内的相对时长逐字一致(否则管理员几小时后点按钮会显示成"3小时前",易被误读为进群时刻);
//   refSec 缺失/非法(如 mock 未带 date)一律回退当前时刻,绝不产出 NaN 文案。
async function loadJoinBanNoticeDetail(env, userId, chatId, refSec) {
	let joinedAt = 0;
	let speakCount = 0;
	try {
		const rawJoinedAt = await dbGetUserGroupJoinedAt(env, userId, chatId);
		if (Number.isFinite(rawJoinedAt) && rawJoinedAt > 0) joinedAt = rawJoinedAt;
	} catch (error) {
		console.error(`[入群关键词回调] 读取入群时间失败(明细行省略): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	try {
		const rawSpeakCount = await dbGetUserGroupSpeakCount(env, userId, chatId);
		if (Number.isInteger(rawSpeakCount) && rawSpeakCount >= 1) speakCount = rawSpeakCount;
	} catch (error) {
		console.error(`[入群关键词回调] 读取发言次数失败(明细行省略): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	const nowSec = Number.isFinite(refSec) && refSec > 0 ? refSec : Math.floor(Date.now() / 1000);
	return { joinedAt, speakCount, nowSec };
}

// 回调兜底:通过 TGID 反查被处理人姓名(取名字逻辑参考 getBanOperatorLabel)。
// 返回可直接喂给 formatUserLabel 的 user 形状对象(含 id);失败/查不到姓名 → null(调用方降级为纯 TGID)。
// 必须独立调 getChat:不复用 getChatInfoCached(其 fallback 是群组语义)、也不复用 getChatInfoFromId(丢 last_name 且无 id)。
async function fetchJoinBanTargetUser(userId) {
	const tgid = String(userId == null ? '' : userId).trim();
	if (!/^\d+$/.test(tgid)) return null;
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChat`;
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ chat_id: tgid })
		});
		const result = await response.json();
		if (!response.ok || !result?.result) return null;
		const chat = result.result;
		const firstName = typeof chat.first_name === 'string' ? chat.first_name : '';
		const lastName = typeof chat.last_name === 'string' ? chat.last_name : '';
		const username = typeof chat.username === 'string' ? chat.username : '';
		// 三种名字来源全空 → 视为查不到,交给调用方降级为纯 TGID
		if (!firstName && !lastName && !username) return null;
		return { id: chat.id ?? Number(tgid), first_name: firstName, last_name: lastName, username };
	} catch (error) {
		// 反查失败仅降级展示(退化为纯 TGID),绝不影响按钮本身的处置结果
		console.log(`[入群关键词回调] 反查被处理人姓名失败(tgid=${tgid}):`, error.message);
		return null;
	}
}

// 回调里还原"被处理人"对象,优先级:
//   1) message.reply_to_message.from —— 通知以 reply 形式挂在违规消息上,即使原文已被删除,
//      Telegram 仍保留该结构(零网络开销,且名字是处罚当时的快照,最准);
//   2) getChat 反查 —— reply 结构缺失时的一次性兜底(每个回调仅执行一次,不重复请求);
//   3) 均失败 → null,由 buildJoinBanTargetLine 退化为 (<code>TGID</code>)。
async function resolveJoinBanCallbackTarget(message, userId) {
	const replyFrom = message?.reply_to_message?.from;
	if (replyFrom && replyFrom.id !== undefined && replyFrom.id !== null) {
		return replyFrom;
	}
	return await fetchJoinBanTargetUser(userId);
}

// 编译入群关键词正则(纯逻辑,无 IO,可单测):
// - 入参先 String()+trim;空 → 用默认规则;
// - 编译失败 → console.error 后回退默认规则重试;
// - 默认规则仍失败(理论上不可能)→ 返回 null 表示本功能禁用,调用方按"不触发"处理。永不抛错。
function resolveJoinBanKeywordRegex(pattern) {
	const raw = String(pattern == null ? '' : pattern).trim();
	const source = raw || JOIN_BAN_KEYWORD_DEFAULT_PATTERN;
	try {
		return new RegExp(source);
	} catch (error) {
		console.error(`[入群关键词] 正则编译失败，回退默认规则: pattern=${source}, error=${error && error.message}`);
	}
	try {
		return new RegExp(JOIN_BAN_KEYWORD_DEFAULT_PATTERN);
	} catch (error) {
		console.error(`[入群关键词] 默认正则编译失败，本功能已禁用: error=${error && error.message}`);
		return null;
	}
}

// 入群即时建档 + 记录入群时间:收到进群消息时,确保新入群真人在"本群"有用户记录(仅补写"健康"档),
// 并写入"最近一次入群时间戳"(秒级,active_group_ids 元素 joinedAt);只有"进群消息"才会触发该时间更新,不等其发言。
// 定位:既有"发言建档"(recordUserActivity)依赖成员先发言才入库;而入群服务消息的 from 是"拉人者"而非
//       被拉入的新成员本人,故新成员本身不会因此入库——本函数修补该空档,对所有群(主群/非主群)生效。
// 与查杀(handleNetworkBlacklistKill)的关系:非主群分支中查杀先跑,无记录用户由其 record 分支建档(本群=健康),
//       随后本函数读到已有记录即按"只增不改"刷新 joinedAt,故查杀行为逐字不变;本函数另外覆盖"bot 非本群管理员"(查杀整群跳过)的群。
// ⚠️ "只增不改"不变量(曾有 P1 事故):本群已有任何记录(白名单/禁言/封禁/管理员等)时必须原样写回 status,绝不覆写为"健康";
//       仅本群记录缺失(含用户无行)时才建档"健康"。原因:若把白名单用户的本群状态覆写为"健康",其重入群时会被
//       "联网黑名单自动查杀"当场禁言,违背源码两处显式承诺("白名单状态已记录,待其重新入群时不会触发查杀")。
// 复用既有 helper(函数体零改动):dbGetUserGroupStatus 在"用户无行/本群无记录/异常"时一律返回 null;
//       dbSetUserGroupStatus 为 upsert,用户无行时建 "仅 tgid + active_group_ids + created_at" 的档案。
// 返回 true 表示本次实际完成了"首次建档"(原本无记录且写入成功);已有记录或写入失败返回 false。
async function ensureUserRecordOnJoin(env, userId, chatId) {
	if (!isDbReady(env)) {
		console.log(`[入群建档] 跳过: 数据库未就绪(未绑定 D1), tgid=${userId}, chatId=${chatId}`);
		return false;
	}
	if (userId === undefined || userId === null) return false;
	if (chatId === undefined || chatId === null) return false;
	try {
		// 先读本群状态:已有任何记录(含白名单/禁言/封禁/管理员)时原样写回 status(只增不改),仅刷新 joinedAt。
		const existingStatus = await dbGetUserGroupStatus(env, userId, chatId);
		// 进群时间戳(秒级):只有"进群消息"触发本函数,发言路径(recordUserActivity)严禁写入 now。
		const now = Math.floor(Date.now() / 1000);
		// 写入:无记录 → 建档"健康";已有记录 → status 原样写回 + 刷新 joinedAt(不传非法值不清零,见 dbSetUserGroupStatus 第 5 参语义)。
		const written = await dbSetUserGroupStatus(env, userId, chatId, existingStatus || GROUP_MEMBER_STATUS.HEALTHY, now);
		// 三类结果均输出观测日志(写入失败 / 首次建档 / 已存在记录),便于线上核对进群建档行为
		if (!written) {
			console.error(`[入群建档] 写入失败: tgid=${userId}, chatId=${chatId}`);
			return false;
		}
		if (existingStatus === null) {
			console.log(`[入群建档] 已建档(首次): tgid=${userId}, chatId=${chatId}, joinedAt=${now}`);
			return true;
		}
		console.log(`[入群建档] 已存在「${existingStatus}」记录,仅刷新进群时间: tgid=${userId}, chatId=${chatId}, joinedAt=${now}`);
		return false;
	} catch (error) {
		// 契约:本函数永不向上抛错(与 markUserGroupStatus 同风格);异常按"未完成建档"返回 false,不阻塞入群处理主流程。
		console.error('[DB] 记录入群时间失败:', error.message);
		return false;
	}
}

// 尽力获取某用户在任一主群的 user 对象(用于 /check 等场景展示资料):
// 逐主群 getChatMember,取第一个能返回 user 的群;查询失败/用户不在群则继续尝试下一个主群。
async function getManagedGroupUser(userId) {
	for (const chatId of GROUP_ID_SET) {
		try {
			const statusResult = await checkUserStatusInChat(chatId, userId);
			if (statusResult?.result?.user) {
				return statusResult.result.user;
			}
		} catch (error) {
			// 用户不在该主群(getChatMember 400)或网络异常 → 尝试下一个主群
			console.log(`获取群成员用户信息失败(主群 ${chatId}):`, error.message);
		}
	}
	return null;
}

// 查询某用户在"指定单个群"的实时群内状态(/check 群内顺带展示用,2026-09-23 新增):
// 返回 { status, mutedUntil }(2026-11-25 起返回对象,此前直接返回状态字符串):
//   - status:GROUP_MEMBER_STATUS 之一(含 NOT_IN_CHAT),语义与改造前完全一致;
//   - mutedUntil:秒级"解禁时间戳",仅当 status===MUTED 且接口给出有效 until_date 时 > 0,其余一律 0。
// 任何异常都不抛错,按"未在该群"降级。
// 判定链:
//   1) getChatMember 抛错(含 HTTP 400:用户不在群/群不存在)→ 未在该群;
//   2) result.ok === false → 未在该群;
//   3) 取 result.status('left'/'kicked'/'member'/'restricted'/'administrator'/'creator')与 can_send_messages
//      走 mapTgStatusToGroupStatus;其中 'left' 明确表示已离开 → 未在该群(优先于"健康"兜底)。
// mutedUntil 取值依据(2026-11-25):Bot API ChatMemberRestricted.until_date 为「限制解除时间」,
//   **0 或缺失 = 永久限制**(不是"未知");且该字段只在 restricted 态出现,故只在 MUTED 时读取,
//   避免其它态(member/administrator/kicked)的脏字段被误判为"临时禁言"。
// 说明:DB 本地记录(dbGetUserGroupStatus)仅作辅助,不参与本函数判定——DB 可能滞后于 Telegram 实时状态,
// "当前群组状态"以实时接口为准,DB 记录转而作为提示明细("本地记录: xxx")由上层拼装。
async function resolveUserGroupStatusInChat(chatId, userId) {
	try {
		const statusResult = await checkUserStatusInChat(chatId, userId);
		if (!statusResult?.result) return { status: GROUP_MEMBER_STATUS.NOT_IN_CHAT, mutedUntil: 0 };
		const member = statusResult.result;
		if (member.status === 'left') return { status: GROUP_MEMBER_STATUS.NOT_IN_CHAT, mutedUntil: 0 };
		const status = mapTgStatusToGroupStatus(member.status, member.can_send_messages);
		// until_date 仅在禁言态有意义:Number.isFinite 过滤掉 undefined/null/字符串/NaN/Infinity 脏值
		const mutedUntil = status === GROUP_MEMBER_STATUS.MUTED
			&& Number.isFinite(member.until_date)
			&& member.until_date > 0
			? Math.floor(member.until_date)
			: 0;
		return { status, mutedUntil };
	} catch (error) {
		// getChatMember 失败(用户不在群 400 / 网络异常)统一按"未在该群"降级,不阻断 /check 主流程
		console.log(`查询用户群内状态失败(chat ${chatId}, user ${userId}):`, error.message);
		return { status: GROUP_MEMBER_STATUS.NOT_IN_CHAT, mutedUntil: 0 };
	}
}

// 恢复用户在全部主群的状态(restoreUserInAllMainGroups)已在多主群核心辅助区定义,
// 旧单群版 restoreUserInManagedGroup 已废弃删除(调用点统一改走逐主群恢复)。
function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function formatUserMention(user) {
	if (!user?.id) {
		return null;
	}

	const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || user.id;
	return `<a href="tg://user?id=${user.id}">${escapeHtml(displayName)}</a>`;
}

// 纯文本用户标识(无 HTML 链接):"用户名(TGID)"。
// 用于自助解封欢迎词等"上下文已明确是对方"的场景,既保留人类可读的名字,又附带 tgid 便于用户核对。
// 与 formatUserMention(返回 <a> 链接,适合主群公开消息中"@提一下")的差异:
//   - 私聊欢迎词不需要再做成链接(对方就在对话框里),纯文本更直观;
//   - 名字在前、TGID 在括号内,符合日常"名字(ID)"的展示习惯,避免只看到一串数字。
//
// 2026-09-04 用户反馈:
//   - 用户名部分做成 tg://user?id= 链接(点击展开用户信息);
//   - TGID 部分用 <code> 包裹(方便点击直接复制 TGID);括号作为普通字符保留在 <code> 外,
//     长按 <code> 内容仅复制纯 TGID 数字,不含括号。
function formatUserLabel(user) {
	if (!user?.id) return '';
	const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || user.id;
	return `<a href="tg://user?id=${escapeHtml(user.id)}">${escapeHtml(displayName)}</a>(<code>${escapeHtml(user.id)}</code>)`;
}

// 封禁场景专用:在 formatUserLabel 基础上对用户名做脱敏(首尾保留、中间 ***),
// 用于群内 /spam /ban 拉黑/禁言通知,避免广告/赌博/违规用户名被 bot 完整复读造成二次传播。
// TGID 仍完整展示(便于管理员核对),括号/格式与 formatUserLabel 一致。
function formatBannedUserLabel(user) {
	if (!user?.id) return '';
	const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || user.id;
	const maskedName = maskDisplayName(displayName);
	return `<a href="tg://user?id=${escapeHtml(user.id)}">${escapeHtml(maskedName)}</a>(<code>${escapeHtml(user.id)}</code>)`;
}

// 查询封禁操作人的展示标签(/check 联网黑名单明细用):通过 TGID 反查操作人姓名,
// 渲染为 "<a href='tg://user?id=TGID'>姓名</a>(<code>TGID</code>)"。
// 注意:此处必须独立调 getChat,严禁复用 getChatInfoCached(其 fallback 'CM技术交流群'/'@CMLiussss'
// 是群组专用语义,用在人身上会显示错误信息)、也不要复用 getChatInfoFromId(只取 first_name 丢 last_name,
// 且返回结构不含 id)。
// 姓名取 first_name + last_name 拼接,两者皆无时退化为 username;
// getChat 失败/查不到姓名时退化为仅展示 "(<code>TGID</code>)",绝不能因姓名查询失败阻断 /check 整体输出。
async function getBanOperatorLabel(operatorTgid) {
	const tgid = String(operatorTgid || '').trim();
	if (!tgid) return '';
	let name = '';
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChat`;
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ chat_id: tgid })
		});
		const result = await response.json();
		if (response.ok && result?.result) {
			const chat = result.result;
			name = [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '';
		}
	} catch (error) {
		// 姓名查询失败仅降级展示(退化为纯 TGID),不阻断 /check 整体输出
		console.log(`查询封禁操作人姓名失败(tgid=${tgid}):`, error.message);
	}
	const safeTgid = escapeHtml(tgid);
	return name
		? `<a href="tg://user?id=${safeTgid}">${escapeHtml(name)}</a>(<code>${safeTgid}</code>)`
		: `(<code>${safeTgid}</code>)`;
}

// [MTPROTO-START] ============================================================
// /check 入群时间 MTProto 补录(增量功能,2026-10-14)
// 设计规格: deliverables/software-company/tgunban-mtproto/design.md (T01–T05)
// 归属: 单一连续区块, 便于 QA 切片; 不得落入 [DB-LAYER-START/END] 区间。
// 关键约束:
//   - 单文件零依赖; cloudflare:sockets 仅允许动态 import + try/catch + 隔离域 promise 缓存;
//   - 全路径 try/catch, 任何失败绝不阻断 /check(零阻断);
//   - 日志统一前缀 [MTProto]; 绝不打印 token / api_hash / auth_key / b 等密钥材料;
//   - /check 补录经 ctx.waitUntil 后台执行, 完成后 editMessageText 二次编辑补上入群时间
//     (偶发任务, 不再为 CPU 预算做保守妥协)。
// ============================================================================

// ---- 常量 ----
const MTPROTO_KV_SESSION = 'mtproto:session:v1';
const MTPROTO_KV_HANDSHAKE = 'mtproto:handshake:v1';
const MTPROTO_SCHEMA_V = 2; // v2: 修复 server_salt 字节序 + session 级 seq_no 延续(旧 v1 会因版本不符被自动清除重建)
const MTPROTO_ROUND_TIMEOUT_MS = 6000; // 单次 socket 操作超时(6–8s)
const MTPROTO_COOLDOWN_SECONDS = 600;  // 握手连续失败后的冷却时长
const MTPROTO_MAX_ATTEMPTS = 3;        // 连续失败次数上限, 达到后进入冷却
const MTPROTO_LAYER = 158;             // invokeWithLayer 层号(参考库同款)
const MTPROTO_DEFAULT_DC_ID = 2;       // 首选 DC(recon 实测连通)
const MTPROTO_QUERYING_LINE = '⏳ 入群时间正在查询中...';
const MTPROTO_FAILED_LINE = '⏳ 入群时间暂时无法获取';
const MTPROTO_BG_MAX_STEPS = 5;        // 后台补录循环步数上限(轮A→轮B→迁移重试…)
const MTPROTO_BG_DEADLINE_MS = 20000;  // 后台补录软预算(毫秒), 防 waitUntil 超时截断

// 生产 DC 列表(端口 443)。来源: core.telegram.org 官方 + 参考库 telegramBaseClient。
const MTPROTO_DC_LIST = [
	{ id: 1, host: '149.154.175.53', port: 443 },
	{ id: 2, host: '149.154.167.51', port: 443 },
	{ id: 3, host: '149.154.175.100', port: 443 },
	{ id: 4, host: '149.154.167.91', port: 443 },
	{ id: 5, host: '91.108.56.130', port: 443 }
];

// Telegram 服务器 RSA 公钥(5 把)。来源: @mtproto/core/src/utils/rsa（常量照抄, 不引入依赖）。
// fp = reverse(SHA1(serialize(modulus‖exponent))[-8:]) 的小写十六进制(16 字符, 用于与服务器返回指纹比对)。
const MTPROTO_RSA_KEYS = [
	{
		fp: 'c3b42b026ce86b21',
		modulusHex: 'c150023e2f70db7985ded064759cfecf0af328e69a41daf4d6f01b538135a6f91f8f8b2a0ec9ba9720ce352efcf6c5680ffc424bd634864902de0b4bd6d49f4e580230e3ae97d95c8b19442b3c0a10d8f5633fecedd6926a7f6dab0ddb7d457f9ea81b8465fcd6fffeed114011df91c059caedaf97625f6c96ecc74725556934ef781d866b34f011fce4d835a090196e9a5f0e4449af7eb697ddb9076494ca5f81104a305b6dd27665722c46b60e5df680fb16b210607ef217652e60236c255f6a28315f4083a96791d7214bf64c1df4fd0db1944fb26a2a57031b32eee64ad15a8ba68885cde74a5bfc920f6abf59ba5c75506373e7130f9042da922179251f',
		exponentHex: '010001'
	},
	{
		fp: '0bc35f3509f7b7a5',
		modulusHex: 'aeec36c8ffc109cb099624685b97815415657bd76d8c9c3e398103d7ad16c9bba6f525ed0412d7ae2c2de2b44e77d72cbf4b7438709a4e646a05c43427c7f184debf72947519680e651500890c6832796dd11f772c25ff8f576755afe055b0a3752c696eb7d8da0d8be1faf38c9bdd97ce0a77d3916230c4032167100edd0f9e7a3a9b602d04367b689536af0d64b613ccba7962939d3b57682beb6dae5b608130b2e52aca78ba023cf6ce806b1dc49c72cf928a7199d22e3d7ac84e47bc9427d0236945d10dbd15177bab413fbf0edfda09f014c7a7da088dde9759702ca760af2b8e4e97cc055c617bd74c3d97008635b98dc4d621b4891da9fb0473047927',
		exponentHex: '010001'
	},
	{
		fp: '15ae5fa8b5529542',
		modulusHex: 'bdf2c77d81f6afd47bd30f29ac76e55adfe70e487e5e48297e5a9055c9c07d2b93b4ed3994d3eca5098bf18d978d54f8b7c713eb10247607e69af9ef44f38e28f8b439f257a11572945cc0406fe3f37bb92b79112db69eedf2dc71584a661638ea5becb9e23585074b80d57d9f5710dd30d2da940e0ada2f1b878397dc1a72b5ce2531b6f7dd158e09c828d03450ca0ff8a174deacebcaa22dde84ef66ad370f259d18af806638012da0ca4a70baa83d9c158f3552bc9158e69bf332a45809e1c36905a5caa12348dd57941a482131be7b2355a5f4635374f3bd3ddf5ff925bf4809ee27c1e67d9120c5fe08a9de458b1b4a3c5d0a428437f2beca81f4e2d5ff',
		exponentHex: '010001'
	},
	{
		fp: 'aeae98e13cd7f94f',
		modulusHex: 'b3f762b739be98f343eb1921cf0148cfa27ff7af02b6471213fed9daa0098976e667750324f1abcea4c31e43b7d11f1579133f2b3d9fe27474e462058884e5e1b123be9cbbc6a443b2925c08520e7325e6f1a6d50e117eb61ea49d2534c8bb4d2ae4153fabe832b9edf4c5755fdd8b19940b81d1d96cf433d19e6a22968a85dc80f0312f596bd2530c1cfb28b5fe019ac9bc25cd9c2a5d8a0f3a1c0c79bcca524d315b5e21b5c26b46babe3d75d06d1cd33329ec782a0f22891ed1db42a1d6c0dea431428bc4d7aabdcf3e0eb6fda4e23eb7733e7727e9a1915580796c55188d2596d2665ad1182ba7abf15aaa5a8b779ea996317a20ae044b820bff35b6e8a1',
		exponentHex: '010001'
	},
	{
		fp: '5a181b2235057d98',
		modulusHex: 'be6a71558ee577ff03023cfa17aab4e6c86383cff8a7ad38edb9fafe6f323f2d5106cbc8cafb83b869cffd1ccf121cd743d509e589e68765c96601e813dc5b9dfc4be415c7a6526132d0035ca33d6d6075d4f535122a1cdfe017041f1088d1419f65c8e5490ee613e16dbf662698c0f54870f0475fa893fc41eb55b08ff1ac211bc045ded31be27d12c96d8d3cfc6a7ae8aa50bf2ee0f30ed507cc2581e3dec56de94f5dc0a7abee0be990b893f2887bd2c6310a1e0a9e3e38bd34fded2541508dc102a9c9b4c95effd9dd2dfe96c29be647d6c69d66ca500843cfaed6e440196f1dbe0e2e22163c61ca48c79116fa77216726749a976a1c4b0944b5121e8c01',
		exponentHex: '010001'
	}
];

// 固定 2048 位 dh_prime(官方常量, DH 参数校验用)。来源: @mtproto/core/src/rpc/index.js。
const MTPROTO_DH_PRIME_HEX = 'c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c3720fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b';

// 错误分类枚举(供 mtpClassifyError 使用, 便于日志只打分类不打敏感上下文)。
const MTPROTO_ERR = {
	T_IMPORT: 'socket-import',
	T_CONNECT: 'connect',
	T_TIMEOUT: 'timeout',
	T_PROTOCOL: 'protocol',
	T_MIGRATE: 'migrate',
	T_AUTH: 'auth',
	T_RPC: 'rpc',
	T_NOTADMIN: 'not-admin',
	T_NOPART: 'not-participant'
};

// ---- 通用字节/大数工具 ----

// Uint8Array → 小写十六进制字符串
function mtpHex(bytes) {
	let s = '';
	for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
	return s;
}

// 十六进制字符串 → Uint8Array; 传 length 时左侧补零到该字节数
function mtpHexToBytes(hex, length) {
	let h = String(hex || '');
	if (h.length % 2) h = '0' + h;
	const out = new Uint8Array(h.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
	if (length && out.length < length) {
		const padded = new Uint8Array(length);
		padded.set(out, length - out.length);
		return padded;
	}
	return out;
}

// 字节数组 → BigInt(大端)
function mtpBytesToBigInt(bytes) {
	let v = 0n;
	for (let i = 0; i < bytes.length; i++) v = (v << 8n) | BigInt(bytes[i]);
	return v;
}

// BigInt → 字节数组(大端); 传 length 时左侧补零到该字节数
function mtpBigIntToBytes(value, length) {
	let hex = BigInt(value).toString(16);
	if (hex.length % 2) hex = '0' + hex;
	return mtpHexToBytes(hex, length);
}

// BigInt → 小端字节序列(length 字节); 与 mtpReader.long()(小端读入)互逆。
// 用于回写 wire 序的 long 字段(如 server_salt), 勿用于大端语义(g_b/auth_key)。
function mtpLongToLeBytes(value, length) {
	let x = BigInt.asUintN(64, BigInt(value));
	const o = new Uint8Array(length || 8);
	for (let i = 0; i < o.length; i++) { o[i] = Number(x & 0xffn); x >>= 8n; }
	return o;
}

function mtpBytesEqual(a, b) {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function mtpConcat() {
	let length = 0;
	for (let i = 0; i < arguments.length; i++) length += arguments[i].length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (let i = 0; i < arguments.length; i++) { out.set(arguments[i], offset); offset += arguments[i].length; }
	return out;
}

function mtpXor(a, b) {
	const out = new Uint8Array(a.length);
	for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
	return out;
}

function mtpRandom(n) {
	const b = new Uint8Array(n);
	crypto.getRandomValues(b);
	return b;
}

// ---- 隔离域动态 import + 缓存 ----
// 动态 import('cloudflare:sockets'); 成功缓存模块, 失败缓存 null。禁止静态 import。
let mtpSocketsPromise = null;
async function mtpGetSockets() {
	if (!mtpSocketsPromise) {
		mtpSocketsPromise = (async () => {
			try {
				const mod = await import('cloudflare:sockets');
				return mod && typeof mod.connect === 'function' ? mod : null;
			} catch (error) {
				console.error('[MTProto] 动态 import cloudflare:sockets 失败:', error && error.message);
				return null;
			}
		})();
	}
	return mtpSocketsPromise;
}

// 能力探测(同步): 有 D1 已就绪 + 有 KV。动态 import 的真正可用性由 await mtpGetSockets() 再确认。
function mtpIsAvailable(env) {
	return Boolean(env && env.KV && isDbReady(env));
}

// 给 promise 包一层超时。
function mtpWithTimeout(promise, ms, label) {
	let timer = null;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error('timeout:' + label)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

// ---- 加密原语 ----
async function mtpSha1(bytes) {
	return new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));
}
async function mtpSha256(bytes) {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

// gzip 解压(零依赖: DecompressionStream;不可用则视为不支持)
async function mtpGunzip(bytes) {
	if (typeof DecompressionStream !== 'function') throw new Error('no-decompression-stream');
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	const buf = await new Response(stream).arrayBuffer();
	return new Uint8Array(buf);
}

// AES 分组密码(纯 JS, FIPS-197; 256-bit key)
const MTPROTO_AES_SBOX = mtpHexToBytes(
	'637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0' +
	'b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a071280e2eb27b275' +
	'09832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cf' +
	'd0efaafb434d338545f9027f503c9fa851a3408f929d38f5bcb6da2110fff3d2' +
	'cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdb' +
	'e0323a0a4906245cc2d3ac629195e479e7c8376d8dd54ea96c56f4ea657aae08' +
	'ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9e' +
	'e1f8981169d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16'
);
const MTPROTO_AES_INV_SBOX = mtpHexToBytes(
	'52096ad53036a538bf40a39e81f3d7fb7ce339829b2fff87348e4344c4dee9cb' +
	'547b9432a6c2233dee4c950b42fac34e082ea16628d924b2765ba2496d8bd125' +
	'72f8f66486689816d4a45ccc5d65b6926c704850fdedb9da5e154657a78d9d84' +
	'90d8ab008cbcd30af7e45805b8b34506d02c1e8fca3f0f02c1afbd0301138a6b' +
	'3a9111414f67dcea97f2cfcef0b4e67396ac7422e7ad3585e2f937e81c75df6e' +
	'47f11a711d29c5896fb7620eaa18be1bfc563e4bc6d279209adbc0fe78cd5af4' +
	'1fdda8338807c731b11210592780ec5f60517fa919b54a0d2de57a9f93c99cef' +
	'a0e03b4dae2af5b0c8ebbb3c83539961172b047eba77d626e169146355210c7d'
);

function mtpAesXt(v) { return ((v << 1) ^ ((v & 0x80) ? 0x1b : 0)) & 0xff; }

function mtpAesGmul(a, b) {
	let p = 0;
	a &= 0xff; b &= 0xff;
	for (let i = 0; i < 8; i++) {
		if (b & 1) p ^= a;
		const hi = a & 0x80;
		a = (a << 1) & 0xff;
		if (hi) a ^= 0x1b;
		b >>= 1;
	}
	return p & 0xff;
}

// AES-256 密钥扩展: 32 字节 key → 240 字节轮密钥(Nr=14, 15 组 × 16)
function mtpAesExpandKey(key) {
	const w = new Uint8Array(240);
	w.set(key.slice(0, 32));
	let rcon = 1;
	const temp = new Uint8Array(4);
	for (let i = 32; i < w.length; i += 4) {
		temp[0] = w[i - 4]; temp[1] = w[i - 3]; temp[2] = w[i - 2]; temp[3] = w[i - 1];
		if (i % 32 === 0) {
			const t = temp[0];
			temp[0] = MTPROTO_AES_SBOX[temp[1]] ^ rcon;
			temp[1] = MTPROTO_AES_SBOX[temp[2]];
			temp[2] = MTPROTO_AES_SBOX[temp[3]];
			temp[3] = MTPROTO_AES_SBOX[t];
			rcon = mtpAesXt(rcon);
		} else if (i % 32 === 16) {
			temp[0] = MTPROTO_AES_SBOX[temp[0]];
			temp[1] = MTPROTO_AES_SBOX[temp[1]];
			temp[2] = MTPROTO_AES_SBOX[temp[2]];
			temp[3] = MTPROTO_AES_SBOX[temp[3]];
		}
		w[i] = w[i - 32] ^ temp[0];
		w[i + 1] = w[i - 31] ^ temp[1];
		w[i + 2] = w[i - 30] ^ temp[2];
		w[i + 3] = w[i - 29] ^ temp[3];
	}
	return w;
}

function mtpAesShiftRows(s) {
	let t;
	t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
	t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
	t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
}

function mtpAesInvShiftRows(s) {
	let t;
	t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
	t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
	t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
}

function mtpAesMixColumns(s) {
	for (let c = 0; c < 4; c++) {
		const i = c * 4;
		const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
		s[i] = mtpAesXt(a0) ^ (mtpAesXt(a1) ^ a1) ^ a2 ^ a3;
		s[i + 1] = a0 ^ mtpAesXt(a1) ^ (mtpAesXt(a2) ^ a2) ^ a3;
		s[i + 2] = a0 ^ a1 ^ mtpAesXt(a2) ^ (mtpAesXt(a3) ^ a3);
		s[i + 3] = (mtpAesXt(a0) ^ a0) ^ a1 ^ a2 ^ mtpAesXt(a3);
	}
}

function mtpAesInvMixColumns(s) {
	for (let c = 0; c < 4; c++) {
		const i = c * 4;
		const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
		s[i] = mtpAesGmul(a0, 14) ^ mtpAesGmul(a1, 11) ^ mtpAesGmul(a2, 13) ^ mtpAesGmul(a3, 9);
		s[i + 1] = mtpAesGmul(a0, 9) ^ mtpAesGmul(a1, 14) ^ mtpAesGmul(a2, 11) ^ mtpAesGmul(a3, 13);
		s[i + 2] = mtpAesGmul(a0, 13) ^ mtpAesGmul(a1, 9) ^ mtpAesGmul(a2, 14) ^ mtpAesGmul(a3, 11);
		s[i + 3] = mtpAesGmul(a0, 11) ^ mtpAesGmul(a1, 13) ^ mtpAesGmul(a2, 9) ^ mtpAesGmul(a3, 14);
	}
}

function mtpAesEncryptBlock(rk, input) {
	const s = new Uint8Array(16);
	for (let i = 0; i < 16; i++) s[i] = input[i] ^ rk[i];
	for (let round = 1; round < 14; round++) {
		for (let i = 0; i < 16; i++) s[i] = MTPROTO_AES_SBOX[s[i]];
		mtpAesShiftRows(s);
		mtpAesMixColumns(s);
		const off = round * 16;
		for (let i = 0; i < 16; i++) s[i] ^= rk[off + i];
	}
	for (let i = 0; i < 16; i++) s[i] = MTPROTO_AES_SBOX[s[i]];
	mtpAesShiftRows(s);
	for (let i = 0; i < 16; i++) s[i] ^= rk[14 * 16 + i];
	return s;
}

function mtpAesDecryptBlock(rk, input) {
	const s = new Uint8Array(16);
	for (let i = 0; i < 16; i++) s[i] = input[i] ^ rk[14 * 16 + i];
	for (let round = 13; round >= 1; round--) {
		mtpAesInvShiftRows(s);
		for (let i = 0; i < 16; i++) s[i] = MTPROTO_AES_INV_SBOX[s[i]];
		const off = round * 16;
		for (let i = 0; i < 16; i++) s[i] ^= rk[off + i];
		mtpAesInvMixColumns(s);
	}
	mtpAesInvShiftRows(s);
	for (let i = 0; i < 16; i++) s[i] = MTPROTO_AES_INV_SBOX[s[i]];
	for (let i = 0; i < 16; i++) s[i] ^= rk[i];
	return s;
}

// AES-256-IGE 加密/解密(key/iv 各 32 字节, 密文长度为 16 的整数倍)
function mtpAesIgeEncrypt(key, iv, data) {
	const rk = mtpAesExpandKey(key);
	const out = new Uint8Array(data.length);
	let ivp = iv.slice(0, 16);
	let iv2p = iv.slice(16, 32);
	const block = new Uint8Array(16);
	for (let i = 0; i < data.length; i += 16) {
		const nextIv2p = data.slice(i, i + 16);
		for (let j = 0; j < 16; j++) block[j] = data[i + j] ^ ivp[j];
		const enc = mtpAesEncryptBlock(rk, block);
		for (let j = 0; j < 16; j++) out[i + j] = enc[j] ^ iv2p[j];
		ivp = out.slice(i, i + 16);
		iv2p = nextIv2p;
	}
	return out;
}

function mtpAesIgeDecrypt(key, iv, data) {
	const rk = mtpAesExpandKey(key);
	const out = new Uint8Array(data.length);
	let ivp = iv.slice(0, 16);
	let iv2p = iv.slice(16, 32);
	const block = new Uint8Array(16);
	for (let i = 0; i < data.length; i += 16) {
		const nextIvp = data.slice(i, i + 16);
		for (let j = 0; j < 16; j++) block[j] = data[i + j] ^ iv2p[j];
		const dec = mtpAesDecryptBlock(rk, block);
		for (let j = 0; j < 16; j++) out[i + j] = dec[j] ^ ivp[j];
		ivp = nextIvp;
		iv2p = out.slice(i, i + 16);
	}
	return out;
}

// RSA_PAD: 255 随机字节, 前 20 字节覆盖 SHA1(data), 紧随其后写入 data。返回 255 字节。
async function mtpRsaPad(dataBytes) {
	const out = mtpRandom(255);
	const hash = await mtpSha1(dataBytes);
	out.set(hash, 0);
	out.set(dataBytes, hash.length);
	return out;
}

// 大数模幂(平方-乘, 逐步取模; 不可用 ** 因为指数可达 256-bit)
/** @param {bigint} base @param {bigint} exp @param {bigint} mod */
function mtpModPow(base, exp, mod) {
	let result = 1n;
	let b = base % mod;
	let e = exp;
	while (e > 0n) {
		if (e & 1n) result = (result * b) % mod;
		e >>= 1n;
		b = (b * b) % mod;
	}
	return result;
}

// D4 预留:把 exp 按 shardBits 从低位到高位分片推进模幂(默认不启用,仅保留 schema 兼容接口)。
// 返回 { value, done, carryState }:carryState 可序列化后跨请求续算。
function mtpModPowSharded(base, exp, mod, shardBits, carryState) {
	const bits = BigInt(shardBits || 32);
	const state = carryState && typeof carryState === 'object' ? carryState : {};
	let acc = state.acc != null ? BigInt(state.acc) : 1n;
	let b = state.b != null ? BigInt(state.b) : (BigInt(base) % BigInt(mod));
	let processed = state.processed != null ? BigInt(state.processed) : 0n;
	const total = BigInt(exp.toString(2).length);
	let step = 0n;
	while (processed + step < total && step < bits) {
		const bit = (BigInt(exp) >> processed) & 1n;
		if (bit) acc = (acc * b) % BigInt(mod);
		b = (b * b) % BigInt(mod);
		processed += 1n;
		step += 1n;
	}
	const done = processed >= total;
	return { value: acc, done, carryState: done ? null : { acc: acc.toString(), b: b.toString(), processed: processed.toString() } };
}

function mtpGcd(a, b) {
	while (b !== 0n) { const t = a % b; a = b; b = t; }
	return a;
}

// Pollard-Brent rho 分解 63-bit 合数 pq → 两个质因子(小者在前)
/** @param {bigint} n @param {bigint} c */
function mtpPollardBrent(n, c) {
	if (n % 2n === 0n) return 2n;
	let y = 2n, r = 1, q = 1n, g = 1n, x = 0n, ys = 0n;
	const m = 128;
	while (g === 1n) {
		x = y;
		for (let i = 0; i < r; i++) y = (y * y + c) % n;
		let k = 0;
		while (k < r && g === 1n) {
			ys = y;
			const lim = Math.min(m, r - k);
			for (let i = 0; i < lim; i++) {
				y = (y * y + c) % n;
				const diff = x > y ? x - y : y - x;
				q = (q * diff) % n;
			}
			g = mtpGcd(q, n);
			k += m;
		}
		r <<= 1;
		if (r > (1 << 20)) break;
	}
	if (g === n) {
		g = 1n;
		while (g === 1n) {
			ys = (ys * ys + c) % n;
			const diff = x > ys ? x - ys : ys - x;
			g = mtpGcd(diff, n);
		}
	}
	return g;
}

function mtpFactorizePq(pqBytes) {
	const n = mtpBytesToBigInt(pqBytes);
	if (n <= 1n) throw new Error('bad-pq');
	const smallPrimes = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n, 53n, 59n, 61n, 67n, 71n, 73n, 79n, 83n, 89n, 97n];
	for (const p of smallPrimes) {
		if (n % p === 0n) {
			const q = n / p;
			return p <= q ? [mtpBigIntToBytes(p), mtpBigIntToBytes(q)] : [mtpBigIntToBytes(q), mtpBigIntToBytes(p)];
		}
	}
	for (let c = 1n; c <= 40n; c++) {
		const d = mtpPollardBrent(n, c);
		if (d > 1n && d < n) {
			const e = n / d;
			return d <= e ? [mtpBigIntToBytes(d), mtpBigIntToBytes(e)] : [mtpBigIntToBytes(e), mtpBigIntToBytes(d)];
		}
	}
	throw new Error('factor-failed');
}

// 按服务器返回指纹列表挑选 RSA 公钥(指纹统一规范化为 16 字符十六进制比对)
function mtpFindRsaKey(fingerprints) {
	for (const fp of fingerprints) {
		const hex = fp.toString(16).padStart(16, '0');
		const found = MTPROTO_RSA_KEYS.find((k) => k.fp === hex);
		if (found) return found;
	}
	return null;
}

// RSA 加密: c = m^e mod n → 256 字节
function mtpRsaEncrypt(key, paddedBytes) {
	const m = mtpBytesToBigInt(paddedBytes);
	const e = BigInt('0x' + key.exponentHex);
	const n = BigInt('0x' + key.modulusHex);
	return mtpBigIntToBytes(mtpModPow(m, e, n), 256);
}

// ---- TL 编码 ----
// 小端 writer,支持 TL 原语与 length-prefixed bytes/string。
function mtpWriter() {
	const arr = [];
	const enc = new TextEncoder();
	const api = {
		i32(v) { arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff); return api; },
		u32(v) { return api.i32(v | 0); },
		long(v) {
			let x = BigInt.asUintN(64, BigInt(v));
			for (let i = 0; i < 8; i++) { arr.push(Number(x & 0xffn)); x >>= 8n; }
			return api;
		},
		raw(u8) { for (let i = 0; i < u8.length; i++) arr.push(u8[i] & 0xff); return api; },
		bytes(u8) {
			const n = u8.length;
			if (n <= 253) arr.push(n);
			else arr.push(254, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff);
			api.raw(u8);
			while (arr.length % 4 !== 0) arr.push(0);
			return api;
		},
		str(s) { return api.bytes(enc.encode(s)); },
		toBytes() { return Uint8Array.from(arr); }
	};
	return api;
}

// 序列化握手段(明文)构造器。
function mtpSerialize(name, params) {
	const w = mtpWriter();
	switch (name) {
		case 'req_pq_multi':
			w.u32(0xbe7e8ef1).raw(params.nonce);
			break;
		case 'p_q_inner_data':
			w.u32(0x83c95aec).bytes(params.pq).bytes(params.p).bytes(params.q).raw(params.nonce).raw(params.server_nonce).raw(params.new_nonce);
			break;
		case 'p_q_inner_data_dc':
			w.u32(0xa9f55f95).bytes(params.pq).bytes(params.p).bytes(params.q).raw(params.nonce).raw(params.server_nonce).raw(params.new_nonce).i32(params.dc);
			break;
		case 'req_DH_params':
			w.u32(0xd712e4be).raw(params.nonce).raw(params.server_nonce).bytes(params.p).bytes(params.q).long(params.public_key_fingerprint).bytes(params.encrypted_data);
			break;
		case 'set_client_DH_params':
			w.u32(0xf5045f1f).raw(params.nonce).raw(params.server_nonce).bytes(params.encrypted_data);
			break;
		case 'client_DH_inner_data':
			w.u32(0x6643b654).raw(params.nonce).raw(params.server_nonce).long(params.retry_id).bytes(params.g_b);
			break;
		case 'invokeWithLayer':
			w.u32(0xda9b0d0d).i32(params.layer).raw(params.query);
			break;
		default:
			throw new Error('unsupported-serialize:' + name);
	}
	return w.toBytes();
}

// 序列化加密段方法查询(作为 invokeWithLayer/initConnection 的 query)。
function mtpSerMethod(name, params) {
	const w = mtpWriter();
	switch (name) {
		case 'help.getConfig':
			w.u32(0xc4f9186b);
			break;
		case 'auth.importBotAuthorization':
			w.u32(0x67a3ff2c).i32(0).i32(params.api_id).str(params.api_hash).str(params.bot_auth_token);
			break;
		case 'channels.getChannels':
			// 用零 hash 的 inputChannel 解析超级群真实 access_hash(实测:bot 传零 hash 被接受并回真值)。
			w.u32(0x0a7f6bbb)
				.u32(0x1cb5c415).i32(1)                              // Vector<InputChannel>, 长度 1
				.u32(0xf35aec28).long(params.channel_id).long(0n);   // inputChannel(channel_id, 0)
			break;
		case 'channels.getParticipant':
			// channel 侧必须带真实 access_hash(零 hash 会被服务器以 CHANNEL_INVALID 拒绝)。
			// user 侧保持零 hash(实测 bot 传零 hash 被接受, 无需解析 user hash)。
			w.u32(0xa0ab6cc6)
				.u32(0xf35aec28).long(params.channel_id).long(params.channel_hash != null ? params.channel_hash : 0n) // inputChannel(真 hash)
				.u32(0xdde8a54c).long(params.user_id).long(0n);      // inputPeerUser(id, 0)
			break;
		default:
			throw new Error('unsupported-method:' + name);
	}
	return w.toBytes();
}

// initConnection 包装(flags=0, 无 proxy/params)
function mtpSerInitConnection(apiId, queryBytes) {
	const w = mtpWriter();
	w.u32(0xc1cd5ea9);
	w.i32(0);
	w.i32(apiId);
	w.str('CF-TGUnbanBot');
	w.str('1.0.0');
	w.str('1.0.0');
	w.str('zh');
	w.str('');
	w.str('zh');
	w.raw(queryBytes);
	return w.toBytes();
}

// ---- TL 解码 ----
function mtpReader(bytes) {
	let o = 0;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const api = {
		get offset() { return o; },
		u8() { return bytes[o++]; },
		i32() { const v = dv.getInt32(o, true); o += 4; return v; },
		u32() { const v = dv.getUint32(o, true); o += 4; return v; },
		long() {
			let v = 0n;
			for (let i = 0; i < 8; i++) v |= BigInt(bytes[o + i]) << BigInt(8 * i);
			o += 8;
			return v;
		},
		int128() { const r = bytes.slice(o, o + 16); o += 16; return r; },
		int256() { const r = bytes.slice(o, o + 32); o += 32; return r; },
		bytes() {
			let n = bytes[o++];
			if (n === 254) { n = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16); o += 3; }
			const r = bytes.slice(o, o + n);
			o += n;
			while (o % 4 !== 0) o++;
			return r;
		},
		str() { return new TextDecoder().decode(api.bytes()); },
		vec(fn) {
			api.u32(); // 构造器 id 0x1cb5c415
			const n = api.i32();
			const list = [];
			for (let i = 0; i < n; i++) list.push(fn(api));
			return list;
		},
		take(n) { const r = bytes.slice(o, o + n); return r; },
		skip(n) { o += n; },
		predicate() { const id = api.u32(); return mtpParseCtor(api, id); }
	};
	return api;
}

// 递归解析服务端构造器(最小集;未知构造器返回占位并不再消费后续字节)。
function mtpParseCtor(r, id) {
	switch (id) {
		case 0x05162463: // resPQ
			return { _: 'resPQ', nonce: r.int128(), server_nonce: r.int128(), pq: r.bytes(), fingerprints: r.vec((x) => x.long()) };
		case 0x79cb045d: // server_DH_params_fail
			return { _: 'server_DH_params_fail', nonce: r.int128(), server_nonce: r.int128(), new_nonce_hash: r.int128() };
		case 0xd0e8075c: // server_DH_params_ok
			return { _: 'server_DH_params_ok', nonce: r.int128(), server_nonce: r.int128(), encrypted_answer: r.bytes() };
		case 0xb5890dba: // server_DH_inner_data
			return { _: 'server_DH_inner_data', nonce: r.int128(), server_nonce: r.int128(), g: r.i32(), dh_prime: r.bytes(), g_a: r.bytes(), server_time: r.i32() };
		case 0x3bcbf734: // dh_gen_ok
			return { _: 'dh_gen_ok', nonce: r.int128(), server_nonce: r.int128(), new_nonce_hash1: r.int128() };
		case 0x46dc1fb9: // dh_gen_retry
			return { _: 'dh_gen_retry', nonce: r.int128(), server_nonce: r.int128(), new_nonce_hash2: r.int128() };
		case 0xa69dae02: // dh_gen_fail
			return { _: 'dh_gen_fail', nonce: r.int128(), server_nonce: r.int128(), new_nonce_hash3: r.int128() };
		case 0xf35c6d01: // rpc_result
			return { _: 'rpc_result', req_msg_id: r.long(), result: r.predicate() };
		case 0x2144ca19: // rpc_error
			return { _: 'rpc_error', error_code: r.i32(), error_message: r.str() };
		case 0x9ec20908: // new_session_created
			return { _: 'new_session_created', first_msg_id: r.long(), unique_id: r.long(), server_salt: r.long() };
		case 0x73f1f8dc: { // msg_container
			const n = r.i32();
			const messages = [];
			for (let i = 0; i < n; i++) {
				const msgId = r.long();
				const seqNo = r.i32();
				const len = r.i32();
				const body = r.take(len);
				r.skip(len);
				const sub = mtpReader(body);
				const parsed = mtpParseCtor(sub, sub.u32());
				messages.push({ _: 'message', msg_id: msgId, seqno: seqNo, body: parsed });
			}
			return { _: 'msg_container', messages };
		}
		case 0x3072cfa1: // gzip_packed
			return { _: 'gzip_packed', packed_data: r.bytes() };
		case 0xedab447b: // bad_server_salt
			return { _: 'bad_server_salt', bad_msg_id: r.long(), bad_msg_seqno: r.i32(), error_code: r.i32(), new_server_salt: r.long() };
		case 0xa7eff811: // bad_msg_notification
			return { _: 'bad_msg_notification', bad_msg_id: r.long(), bad_msg_seqno: r.i32(), error_code: r.i32() };
		case 0x62d6b459: // msgs_ack
			return { _: 'msgs_ack', msg_ids: r.vec((x) => x.long()) };
		case 0x347773c5: // pong
			return { _: 'pong', msg_id: r.long(), ping_id: r.long() };
		case 0xdfb80317: // channels.channelParticipant : 只取 participant,不解析 chats/users
			return { _: 'channels.channelParticipant', participant: r.predicate() };
		case 0xc00c07c0: // channelParticipant
			return { _: 'channelParticipant', user_id: r.long(), date: r.i32() };
		case 900251559: // channelParticipantSelf
			return { _: 'channelParticipantSelf', flags: r.i32(), user_id: r.long(), inviter_id: r.long(), date: r.i32() };
		case 803602899: // channelParticipantCreator(无 date)
			return { _: 'channelParticipantCreator', flags: r.i32(), user_id: r.long() };
		case 885242707: { // channelParticipantAdmin
			// 参考库: flags.can_edit=bit0, flags.self=bit1, inviter_id 条件位 = flags&2(bit1,即 self)。
			const flags = r.i32();
			const userId = r.long();
			if (flags & 2) r.long(); // inviter_id(可选, 条件位 self=flags&2)
			const promotedBy = r.long();
			const date = r.i32();
			return { _: 'channelParticipantAdmin', user_id: userId, promoted_by: promotedBy, date };
		}
		// ---- Peer predicate(消费字节; 供 channelParticipantBanned.kicked 的 peer 字段解析) ----
		case 1498486562: // peerUser#59511722
			return { _: 'peerUser', user_id: r.long() };
		case 918946202: // peerChat#36c6019a
			return { _: 'peerChat', chat_id: r.long() };
		case 2728736542: // peerChannel#a2a5371e
			return { _: 'peerChannel', channel_id: r.long() };
		case 1844969806: // channelParticipantBanned#6df8014e(旧版, 无 rank)
		case 3589320081: { // channelParticipantBanned#d5f0ad91(新版, rank:flags.2?string 位于末尾, 不影响 date 位置)
			// schema: flags:int → peer:Peer → kicked_by:long → date:int → banned_rights → rank
			// D6 修订(2025-10): date 官方语义 = "When did the user join the group" → 采用为入群时间;
			// 沿用"读所需即止"模式, 不读取 date 之后的条件字段(banned_rights/rank)。
			const flags = r.i32();
			const peer = r.predicate();
			const kicked_by = r.long();
			const date = r.i32();
			return { _: 'channelParticipantBanned', flags, left: Boolean(flags & 1), peer, kicked_by, date };
		}
		case 782418132: // auth.authorization
			return { _: 'auth.authorization' };
		case 0x64ff9fd5: // messages.chats
			return { _: 'messages.chats', chats: r.vec(() => r.predicate()) };
		case 0x9cd81144: // messages.chatsSlice(count:int, chats:Vector<Chat>) → 统一为 messages.chats
			r.i32(); // 跳过 count
			return { _: 'messages.chats', chats: r.vec(() => r.predicate()) };
		case 0x83259464: { // channel: 仅取 id/access_hash(注意 flags 与 id 之间还有一个 flags2:int)
			const flags = r.i32();
			r.i32(); // flags2
			const id = r.long();
			const access_hash = (flags & 0x2000) ? r.long() : null; // access_hash 条件位 bit13
			return { _: 'channel', id, access_hash };
		}
		default:
			return { _: 'unsupported', id };
	}
}

// ---- 传输层 ----
// 从 socket readable 的 reader 构造带缓冲的字节读取器。
function mtpSocketReader(reader) {
	let buf = new Uint8Array(0);
	return {
		async read(n) {
			while (buf.length < n) {
				const { value, done } = await reader.read();
				if (done) throw new Error('socket-closed');
				buf = mtpConcat(buf, value);
			}
			const out = buf.slice(0, n);
			buf = buf.slice(n);
			return out;
		}
	};
}

// intermediate 传输帧: 首包前置 4 字节 0xEEEEEEEE, 每包 [len:u32 LE][payload]
function mtpFrame(payload, isFirst) {
	const w = mtpWriter();
	if (isFirst) w.u32(0xeeeeeeee);
	w.i32(payload.length);
	w.raw(payload);
	return w.toBytes();
}

async function mtpConnect(dc) {
	const sockets = await mtpGetSockets();
	if (!sockets) throw new Error('no-sockets');
	const socket = sockets.connect({ hostname: dc.host, port: dc.port });
	await mtpWithTimeout(socket.opened, MTPROTO_ROUND_TIMEOUT_MS, 'connect');
	const writer = socket.writable.getWriter();
	const sr = mtpSocketReader(socket.readable.getReader());
	return { socket, writer, sr, dcId: dc.id, firstSend: true, seqNo: 0, lastMessageId: 0n, timeOffset: 0 };
}

// 读取一个 intermediate 帧([len][payload])
async function mtpReadFrame(ctx, timeoutMs) {
	const header = await mtpWithTimeout(ctx.sr.read(4), timeoutMs || MTPROTO_ROUND_TIMEOUT_MS, 'read-header');
	const len = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, true);
	if (len === 0) return new Uint8Array(0);
	return await mtpWithTimeout(ctx.sr.read(len), timeoutMs || MTPROTO_ROUND_TIMEOUT_MS, 'read-body');
}

// msg_id: 64-bit = (timeSec << 32) | (ms<<21 | rnd<<3 | 4), 保证单调递增
function mtpMsgId(ctx) {
	const now = Date.now();
	const timeSec = Math.floor(now / 1000) + (ctx.timeOffset || 0);
	const timeMSec = now % 1000;
	const rnd = Math.floor(Math.random() * 0xffff);
	let id = (BigInt(timeSec) << 32n) | (BigInt((timeMSec << 21) | (rnd << 3) | 4) & 0xffffffffn);
	if (id <= ctx.lastMessageId) id = ctx.lastMessageId + 4n;
	ctx.lastMessageId = id;
	return id;
}

// seq_no: content 相关 +1 并自增
// 注: 早期实现按"连接级 ctx.seqNo"计数, 新连接会归零导致同 session_id 的 seq 回退(服务器回 bad_msg_notification 32)。
// 发送路径已改为会话级 mtpTakeSeqNo(session); 此函数仅为兼容保留(QA 引用), 不再用于发送。
function mtpSeqNo(ctx, contentRelated) {
	let seqNo = ctx.seqNo * 2;
	if (contentRelated) { seqNo += 1; ctx.seqNo += 1; }
	return seqNo;
}

// 会话级 seq_no 归号(per-session 单调)。content 消息: 线路 seq = used*2+1, 且"发送即占号"(消息可能已达服务器, 绝不回退)。
// 非 content(ack 等): seq = used*2, 不占用计数。返回值即写入线路的 seq_no(int32)。
// seqNo 异常(非整数/负)按 0 兜底, 不抛错(SCHEMA 校验会拦正常路径, 探针/边界仍可能构造)。
function mtpTakeSeqNo(session, contentRelated) {
	const used = Number.isInteger(session.seqNo) && session.seqNo >= 0 ? session.seqNo : 0;
	if (contentRelated) {
		session.seqNo = used + 1; // 占号: 无论后续成败都不回退
		return used * 2 + 1;
	}
	session.seqNo = used;
	return used * 2;
}

// 明文消息: auth_key_id(8=0) + msg_id(8) + msg_len(4) + payload
async function mtpSendPlain(ctx, payload) {
	const msgId = mtpMsgId(ctx);
	const w = mtpWriter();
	w.long(0n).long(msgId).i32(payload.length).raw(payload);
	await mtpWithTimeout(ctx.writer.write(mtpFrame(w.toBytes(), ctx.firstSend)), MTPROTO_ROUND_TIMEOUT_MS, 'write');
	ctx.firstSend = false;
	return msgId;
}

// 从 auth_key + msg_key 推导 AES-IGE key/iv
async function mtpAesKeyIv(authKey, messageKey, isServer) {
	const x = isServer ? 8 : 0;
	const sha256a = await mtpSha256(mtpConcat(messageKey, authKey.slice(x, 36 + x)));
	const sha256b = await mtpSha256(mtpConcat(authKey.slice(40 + x, 76 + x), messageKey));
	const key = mtpConcat(sha256a.slice(0, 8), sha256b.slice(8, 24), sha256a.slice(24, 32));
	const iv = mtpConcat(sha256b.slice(0, 8), sha256a.slice(8, 24), sha256b.slice(24, 32));
	return { key, iv };
}

// 加密消息: auth_key_id + msg_key + AES-IGE(salt‖session_id‖msg_id‖seq_no‖len‖data‖padding)
async function mtpSendEncrypted(ctx, session, data, contentRelated = true) {
	const authKey = session.authKey;
	const msgId = mtpMsgId(ctx);
	const seqNo = mtpTakeSeqNo(session, contentRelated);
	const minPadding = 12;
	const unpadded = (32 + data.length + minPadding) % 16;
	const padding = minPadding + (unpadded ? 16 - unpadded : 0);
	const w = mtpWriter();
	w.raw(session.serverSalt).raw(session.sessionId).long(msgId).i32(seqNo).i32(data.length).raw(data).raw(mtpRandom(padding));
	const plain = w.toBytes();
	const messageKey = (await mtpSha256(mtpConcat(authKey.slice(88, 120), plain))).slice(8, 24);
	const { key, iv } = await mtpAesKeyIv(authKey, messageKey, false);
	const encrypted = mtpAesIgeEncrypt(key, iv, plain);
	const authKeyId = (await mtpSha1(authKey)).slice(-8);
	await mtpWithTimeout(ctx.writer.write(mtpFrame(mtpConcat(authKeyId, messageKey, encrypted), ctx.firstSend)), MTPROTO_ROUND_TIMEOUT_MS, 'write');
	ctx.firstSend = false;
	return msgId;
}

// 读取并解密一帧(明文段) → 解析构造器
async function mtpReadPlain(ctx, timeoutMs) {
	const frame = await mtpReadFrame(ctx, timeoutMs);
	const r = mtpReader(frame);
	r.long(); r.long(); r.i32(); // auth_key_id, msg_id, msg_len
	return mtpParseCtor(r, r.u32());
}

// 读取并解密一帧(加密段) → 解析顶层构造器(校验 msg_key)
async function mtpReadEncrypted(ctx, session, timeoutMs) {
	const frame = await mtpReadFrame(ctx, timeoutMs);
	const authKey = session.authKey;
	const msgKey = frame.slice(8, 24);
	const encrypted = frame.slice(24);
	const { key, iv } = await mtpAesKeyIv(authKey, msgKey, true);
	const plain = mtpAesIgeDecrypt(key, iv, encrypted);
	const computed = (await mtpSha256(mtpConcat(authKey.slice(96, 128), plain))).slice(8, 24);
	if (!mtpBytesEqual(computed, msgKey)) {
		console.error('[MTProto] 加密消息 msg_key 校验失败(已忽略该帧)');
		return null;
	}
	const r = mtpReader(plain);
	r.long(); r.long(); r.long(); r.i32(); // salt, session_id, msg_id, seq_no
	const length = r.i32();
	const body = r.take(length);
	const sub = mtpReader(body);
	return mtpParseCtor(sub, sub.u32());
}

// 处理一条加密段顶层消息(含容器递归), 直到拿到匹配 reqMsgId 的 rpc_result。
// 返回: { done, result?, badSalt?, newSalt? }
async function mtpDispatchMessage(ctx, session, msg, reqMsgId) {
	if (!msg) return { done: false };
	if (msg._ === 'msg_container') {
		for (const m of msg.messages) {
			const res = await mtpDispatchMessage(ctx, session, m.body, reqMsgId);
			if (res.done) return res;
		}
		return { done: false };
	}
	if (msg._ === 'gzip_packed') {
		const inner = await mtpUnwrapGzip(msg);
		return await mtpDispatchMessage(ctx, session, inner, reqMsgId);
	}
	if (msg._ === 'new_session_created') {
		if (msg.server_salt != null) session.serverSalt = mtpLongToLeBytes(msg.server_salt, 8); // wire 序(小端), 勿用大端
		return { done: false };
	}
	if (msg._ === 'bad_server_salt') {
		if (reqMsgId != null && msg.bad_msg_id === reqMsgId) {
			return { done: true, badSalt: true, newSalt: mtpLongToLeBytes(msg.new_server_salt, 8) }; // wire 序(小端), 勿用大端
		}
		return { done: false };
	}
	if (msg._ === 'bad_msg_notification') {
		// 可观测性提升: 不再静默丢弃(此前 seq 回退/其它告警不可见)。最小变更, 不自动重建。
		console.error('[MTProto] bad_msg_notification: code=' + msg.error_code + ', bad_msg_id=' + (msg.bad_msg_id != null ? msg.bad_msg_id.toString(16) : 'null'));
		return { done: false };
	}
	if (msg._ === 'msgs_ack') return { done: false };
	if (msg._ === 'rpc_result') {
		if (reqMsgId == null || msg.req_msg_id === reqMsgId) {
			let result = msg.result;
			if (result && result._ === 'gzip_packed') result = await mtpUnwrapGzip(result);
			return { done: true, result };
		}
		return { done: false };
	}
	return { done: false };
}

// 解压 gzip_packed 并解析内层构造器
async function mtpUnwrapGzip(msg) {
	try {
		const bytes = await mtpGunzip(msg.packed_data);
		const sub = mtpReader(bytes);
		return mtpParseCtor(sub, sub.u32());
	} catch (error) {
		console.error('[MTProto] gzip 解压失败(已忽略):', error && error.message);
		return { _: 'unsupported', id: 0 };
	}
}

async function mtpWaitResult(ctx, session, reqMsgId, timeoutMs) {
	const deadline = Date.now() + (timeoutMs || MTPROTO_ROUND_TIMEOUT_MS);
	while (Date.now() < deadline) {
		let msg;
		try {
			msg = await mtpReadEncrypted(ctx, session, Math.max(500, deadline - Date.now()));
		} catch (error) {
			if (String(error && error.message).startsWith('timeout:')) return { done: true, timeout: true };
			throw error;
		}
		const res = await mtpDispatchMessage(ctx, session, msg, reqMsgId);
		if (res.done) return res;
	}
	return { done: true, timeout: true };
}

// 发起一次加密 RPC(自动包裹 invokeWithLayer(initConnection(...)));bad_server_salt 时用新 salt 重发一次。
async function mtpRpcCall(ctx, session, queryBytes, timeoutMs) {
	for (let attempt = 0; attempt < 2; attempt++) {
		const initConn = mtpSerInitConnection(TG_API_ID, queryBytes);
		const payload = mtpSerialize('invokeWithLayer', { layer: MTPROTO_LAYER, query: initConn });
		const reqMsgId = await mtpSendEncrypted(ctx, session, payload, true);
		const res = await mtpWaitResult(ctx, session, reqMsgId, timeoutMs);
		if (res.badSalt && res.newSalt) { session.serverSalt = res.newSalt; continue; }
		if (res.timeout) return { ok: false, kind: MTPROTO_ERR.T_TIMEOUT };
		const r = res.result;
		if (r && r._ === 'rpc_error') {
			const cls = mtpClassifyError({ error_message: r.error_message, error_code: r.error_code });
			return { ok: false, kind: cls.kind, nextDcId: cls.dcId, error: r };
		}
		return { ok: true, result: r };
	}
	return { ok: false, kind: MTPROTO_ERR.T_TIMEOUT };
}

// ---- 错误分类 ----
function mtpClassifyError(err) {
	const msg = String((err && (err.error_message || err.message)) || err || '');
	const migrate = msg.match(/(?:PHONE|NETWORK|USER|FILE|DC)_MIGRATE_(\d+)/);
	if (migrate) return { kind: MTPROTO_ERR.T_MIGRATE, dcId: parseInt(migrate[1], 10) };
	if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|AUTH_KEY_INVALID|AUTH_KEY_DUPLICATED|USER_DEACTIVATED|AUTH_KEY_PERM_EMPTY/.test(msg)) return { kind: MTPROTO_ERR.T_AUTH };
	if (/CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN/.test(msg)) return { kind: MTPROTO_ERR.T_NOTADMIN };
	if (/USER_NOT_PARTICIPANT|PARTICIPANT_ID_INVALID|CHANNEL_INVALID|PEER_ID_INVALID|CHANNEL_PRIVATE/.test(msg)) return { kind: MTPROTO_ERR.T_NOPART };
	if (/timeout:/.test(msg)) return { kind: MTPROTO_ERR.T_TIMEOUT };
	if (/socket|connect|network|closed/i.test(msg)) return { kind: MTPROTO_ERR.T_CONNECT };
	return { kind: MTPROTO_ERR.T_RPC };
}

// ---- 握手状态 KV ----
async function mtpKvGet(env, key) {
	try {
		const raw = await env.KV.get(key);
		return raw ? JSON.parse(raw) : null;
	} catch (_) { return null; }
}
async function mtpKvPut(env, key, obj) {
	try { await env.KV.put(key, JSON.stringify(obj)); return true; }
	catch (error) { console.error('[MTProto] KV 写入失败:', error && error.message); return false; }
}
async function mtpKvDel(env, key) {
	try { await env.KV.delete(key); return true; }
	catch (error) { console.error('[MTProto] KV 删除失败:', error && error.message); return false; }
}

async function mtpLoadHandshake(env) {
	const st = await mtpKvGet(env, MTPROTO_KV_HANDSHAKE);
	if (!st || st.v !== MTPROTO_SCHEMA_V || !st.stage) {
		if (st) await mtpKvDel(env, MTPROTO_KV_HANDSHAKE); // 状态损坏 → 安全清空
		return null;
	}
	return st;
}
async function mtpSaveHandshake(env, st) { return mtpKvPut(env, MTPROTO_KV_HANDSHAKE, st); }
async function mtpClearHandshake(env) { return mtpKvDel(env, MTPROTO_KV_HANDSHAKE); }

async function mtpLoadSession(env) {
	const st = await mtpKvGet(env, MTPROTO_KV_SESSION);
	// 完整校验: 版本/凭据/会话级 seqNo 计数任一缺失 → 结构损坏, 安全清空重建。
	// (线上旧 v1 会话含被污染的 server_salt, 且缺 seqNo, 借此 + 版本不符一并清除)
	if (!st || st.v !== MTPROTO_SCHEMA_V || !st.authKey || !Number.isInteger(st.seqNo)) {
		if (st) await mtpKvDel(env, MTPROTO_KV_SESSION);
		return null;
	}
	return st;
}
async function mtpSaveSession(env, st) { return mtpKvPut(env, MTPROTO_KV_SESSION, st); }
async function mtpClearSession(env) { return mtpKvDel(env, MTPROTO_KV_SESSION); }

// 构建可持久化的 session 记录: 密钥材料转十六进制; 含会话级 seqNo 延续计数。
// existing 存在时保留其 createdAt/lastQueryFailedAt; 否则用当前时间。
function mtpSessionRecord(session, dcId, tokenFp, existing) {
	const nowSec = Math.floor(Date.now() / 1000);
	return {
		v: MTPROTO_SCHEMA_V,
		dcId: dcId,
		authKey: mtpHex(session.authKey),
		serverSalt: mtpHex(session.serverSalt),
		sessionId: mtpHex(session.sessionId),
		timeOffset: session.timeOffset || 0,
		seqNo: Number.isInteger(session.seqNo) && session.seqNo >= 0 ? session.seqNo : 0,
		channelCacheId: session.channelCacheId || '',
		channelCacheHash: session.channelCacheHash || '',
		tokenFp: tokenFp,
		createdAt: (existing && existing.createdAt) || nowSec,
		lastUsedAt: nowSec,
		lastQueryFailedAt: (existing && existing.lastQueryFailedAt) || 0
	};
}

// 失败计数/冷却(≤3 次后冷却 10 分钟)
async function mtpBumpFailure(env) {
	try {
		const st = (await mtpKvGet(env, MTPROTO_KV_HANDSHAKE)) || { v: MTPROTO_SCHEMA_V, stage: 'failed', failCount: 0, cooldownUntil: 0 };
		st.failCount = (st.failCount || 0) + 1;
		if (st.failCount >= MTPROTO_MAX_ATTEMPTS) {
			st.stage = 'cooldown';
			st.cooldownUntil = Math.floor(Date.now() / 1000) + MTPROTO_COOLDOWN_SECONDS;
		}
		await mtpSaveHandshake(env, st);
	} catch (error) {
		console.error('[MTProto] 记录握手失败计数异常:', error && error.message);
	}
}

// token/api 指纹(sha256(bot_token‖api_id‖api_hash)[:8] 十六进制),不落明文。
async function mtpTokenFingerprint(env) {
	const seed = `${BOT_TOKEN || ''}|${TG_API_ID || ''}|${TG_API_HASH || ''}`;
	const hash = await mtpSha256(new TextEncoder().encode(seed));
	return mtpHex(hash.slice(0, 8));
}

async function mtpVerifyGenOk(newNonce, auxHash, genOkHash1) {
	const check = (await mtpSha1(mtpConcat(newNonce, new Uint8Array([1]), auxHash))).slice(4, 20);
	return mtpBytesEqual(check, genOkHash1);
}

// 校验服务器 DH 参数(g=3; dh_prime 等于固定常量; 1 < g_a < p-1 且 g_a ≥ 2^(2048-64) 且 g_a < p-2^(2048-64))
function mtpVerifyDhParams(g, dhPrimeBytes, gABytes) {
	if (g !== 3) throw new Error('dh.g != 3');
	if (mtpHex(dhPrimeBytes) !== MTPROTO_DH_PRIME_HEX) throw new Error('dh_prime incorrect');
	const p = mtpBytesToBigInt(dhPrimeBytes);
	const gA = mtpBytesToBigInt(gABytes);
	if (gA <= 1n) throw new Error('g_a <= 1');
	if (gA >= p - 1n) throw new Error('g_a >= p-1');
	const twoPow = 1n << BigInt(2048 - 64);
	if (gA < twoPow) throw new Error('g_a < 2^(2048-64)');
	if (gA >= p - twoPow) throw new Error('g_a >= p-2^(2048-64)');
}

// ---- 轮 A:单连接内完成 DH(req_pq_multi → dh_gen_ok),成功写 handshake ----
async function mtpHandshakeRoundA(env, nextDcId) {
	const dcId = nextDcId || MTPROTO_DEFAULT_DC_ID;
	const dc = MTPROTO_DC_LIST.find((d) => d.id === dcId) || MTPROTO_DC_LIST[1];
	let ctx = null;
	try {
		ctx = await mtpConnect(dc);
		const nonce = mtpRandom(16);
		await mtpSendPlain(ctx, mtpSerialize('req_pq_multi', { nonce }));
		const resPQ = await mtpReadPlain(ctx);
		if (!resPQ || resPQ._ !== 'resPQ') throw new Error('expect-resPQ');
		if (!mtpBytesEqual(resPQ.nonce, nonce)) throw new Error('nonce-mismatch');
		const serverNonce = resPQ.server_nonce;
		const key = mtpFindRsaKey(resPQ.fingerprints);
		if (!key) throw new Error('no-rsa-key');
		const [pBytes, qBytes] = mtpFactorizePq(resPQ.pq);
		const newNonce = mtpRandom(32);
		// 默认 DC 用 p_q_inner_data;迁移场景(nextDcId)用 p_q_inner_data_dc 使 auth_key 绑定目标 DC
		const innerBytes = nextDcId
			? mtpSerialize('p_q_inner_data_dc', { pq: resPQ.pq, p: pBytes, q: qBytes, nonce, server_nonce: serverNonce, new_nonce: newNonce, dc: nextDcId })
			: mtpSerialize('p_q_inner_data', { pq: resPQ.pq, p: pBytes, q: qBytes, nonce, server_nonce: serverNonce, new_nonce: newNonce });
		const encryptedData = mtpRsaEncrypt(key, await mtpRsaPad(innerBytes));
		await mtpSendPlain(ctx, mtpSerialize('req_DH_params', {
			nonce,
			server_nonce: serverNonce,
			p: pBytes,
			q: qBytes,
			public_key_fingerprint: BigInt('0x' + key.fp),
			encrypted_data: encryptedData
		}));
		const dhOk = await mtpReadPlain(ctx);
		if (!dhOk || dhOk._ !== 'server_DH_params_ok') throw new Error('expect-server_DH_params_ok');
		if (!mtpBytesEqual(dhOk.nonce, nonce) || !mtpBytesEqual(dhOk.server_nonce, serverNonce)) throw new Error('dh-nonce-mismatch');

		// 临时 AES key/iv
		const shaNC = await mtpSha1(mtpConcat(newNonce, serverNonce));
		const shaCN = await mtpSha1(mtpConcat(serverNonce, newNonce));
		const tmpKey = mtpConcat(shaNC, shaCN.slice(0, 12));
		const tmpIv = mtpConcat(shaCN.slice(12, 20), await mtpSha1(mtpConcat(newNonce, newNonce)), newNonce.slice(0, 4));
		const decrypted = mtpAesIgeDecrypt(tmpKey, tmpIv, dhOk.encrypted_answer);
		const innerHash = decrypted.slice(0, 20);
		const innerBody = decrypted.slice(20);
		const ir = mtpReader(innerBody);
		const dhInner = mtpParseCtor(ir, ir.u32());
		if (!dhInner || dhInner._ !== 'server_DH_inner_data') throw new Error('expect-server_DH_inner_data');
		if (!mtpBytesEqual(innerHash, await mtpSha1(innerBody.slice(0, ir.offset)))) throw new Error('dh-inner-hash');
		if (!mtpBytesEqual(dhInner.nonce, nonce) || !mtpBytesEqual(dhInner.server_nonce, serverNonce)) throw new Error('dh-inner-nonce');

		mtpVerifyDhParams(dhInner.g, dhInner.dh_prime, dhInner.g_a);
		const p = mtpBytesToBigInt(dhInner.dh_prime);
		const gA = mtpBytesToBigInt(dhInner.g_a);

		// b = 2048-bit 随机(与参考库一致); g_b = g^b mod p
		const bBytes = mtpRandom(256);
		const b = mtpBytesToBigInt(bBytes);
		const gB = mtpBigIntToBytes(mtpModPow(3n, b, p), 256);
		const clientInnerBytes = mtpSerialize('client_DH_inner_data', { nonce, server_nonce: serverNonce, retry_id: 0n, g_b: gB });
		const clientHash = await mtpSha1(clientInnerBytes);
		const padLen = 16 - ((clientHash.length + clientInnerBytes.length) % 16);
		const enc = mtpAesIgeEncrypt(tmpKey, tmpIv, mtpConcat(clientHash, clientInnerBytes, mtpRandom(padLen)));
		await mtpSendPlain(ctx, mtpSerialize('set_client_DH_params', { nonce, server_nonce: serverNonce, encrypted_data: enc }));
		const genOk = await mtpReadPlain(ctx);
		if (!genOk || (genOk._ !== 'dh_gen_ok' && genOk._ !== 'dh_gen_retry' && genOk._ !== 'dh_gen_fail')) throw new Error('expect-dh_gen_ok');
		if (genOk._ === 'dh_gen_fail') throw new Error('dh_gen_fail');
		if (genOk._ === 'dh_gen_retry') throw new Error('dh_gen_retry');
		if (!mtpBytesEqual(genOk.nonce, nonce) || !mtpBytesEqual(genOk.server_nonce, serverNonce)) throw new Error('gen-ok-nonce');

		const serverSalt = mtpXor(newNonce.slice(0, 8), serverNonce.slice(0, 8));
		const handshake = {
			v: MTPROTO_SCHEMA_V,
			stage: 'round_a_done',
			dcId,
			nonce: mtpHex(nonce),
			serverNonce: mtpHex(serverNonce),
			newNonce: mtpHex(newNonce),
			tmpAesKey: mtpHex(tmpKey),
			tmpAesIv: mtpHex(tmpIv),
			b: mtpHex(bBytes),
			gB: mtpHex(gB),
			gABytes: mtpHex(dhInner.g_a),
			dhPrimeHex: mtpHex(dhInner.dh_prime),
			serverSalt: mtpHex(serverSalt),
			genOkHash1: mtpHex(genOk.new_nonce_hash1),
			failCount: 0,
			cooldownUntil: 0,
			shardStep: 0,
			shardAcc: ''
		};
		await mtpSaveHandshake(env, handshake);
		console.log(`[MTProto] 轮 A 完成(dc=${dcId}, gB_sha256_8=${mtpHex((await mtpSha256(gB)).slice(0, 8))})`);
		return { ok: true, dcId };
	} catch (error) {
		console.error('[MTProto] 轮 A 失败:', mtpClassifyError(error).kind, '-', error && error.message);
		await mtpBumpFailure(env);
		return { ok: false, err: mtpClassifyError(error).kind };
	} finally {
		if (ctx && ctx.socket) { try { await ctx.socket.close(); } catch (_) { /* ignore */ } }
	}
}

// ---- 轮 B:算 auth_key + 校验 dh_gen_ok + bot 登录 + getParticipant + 会话落盘 ----
async function mtpHandshakeRoundB(env, tgid, currentChatId) {
	const hs = await mtpLoadHandshake(env);
	if (!hs || hs.stage !== 'round_a_done') return { ok: false, err: 'no-handshake' };
	const dc = MTPROTO_DC_LIST.find((d) => d.id === hs.dcId) || MTPROTO_DC_LIST[1];
	let ctx = null;
	try {
		// auth_key = g_a^b mod dh_prime(第二处 modexp,纯本地计算)
		const b = mtpBytesToBigInt(mtpHexToBytes(hs.b));
		const gA = mtpBytesToBigInt(mtpHexToBytes(hs.gABytes));
		const p = mtpBytesToBigInt(mtpHexToBytes(hs.dhPrimeHex));
		const authKey = mtpBigIntToBytes(mtpModPow(gA, b, p), 256);
		const auxHash = (await mtpSha1(authKey)).slice(0, 8);
		if (!(await mtpVerifyGenOk(mtpHexToBytes(hs.newNonce), auxHash, mtpHexToBytes(hs.genOkHash1)))) {
			console.error('[MTProto] 轮 B 校验 dh_gen_ok 失败,清握手重建');
			await mtpClearHandshake(env);
			await mtpBumpFailure(env);
			return { ok: false, err: 'gen-ok-hash' };
		}
		ctx = await mtpConnect(dc);
		const session = {
			authKey,
			serverSalt: mtpHexToBytes(hs.serverSalt),
			sessionId: mtpRandom(8),
			timeOffset: 0,
			seqNo: 0 // 会话级 content 消息计数(login=1, 后续查询递增)
		};
		const tokenFp = await mtpTokenFingerprint(env);
		// bot 登录
		const login = await mtpRpcCall(ctx, session, mtpSerMethod('auth.importBotAuthorization', {
			api_id: TG_API_ID,
			api_hash: TG_API_HASH,
			bot_auth_token: BOT_TOKEN || ''
		}));
		if (!login.ok) {
			if (login.kind === MTPROTO_ERR.T_MIGRATE && login.nextDcId) {
				console.error(`[MTProto] 轮 B 收到 DC 迁移: nextDcId=${login.nextDcId}`);
				await mtpSaveHandshake(env, { v: MTPROTO_SCHEMA_V, stage: 'migrate', nextDcId: login.nextDcId, failCount: 0, cooldownUntil: 0 });
				return { ok: false, migrating: true, nextDcId: login.nextDcId };
			}
			console.error('[MTProto] 轮 B bot 登录失败:', login.kind);
			await mtpBumpFailure(env);
			return { ok: false, err: login.kind };
		}
		// 登录成功后持久化会话(登录凭据与连接无关); 带当前 seqNo(login 已占号)
		await mtpSaveSession(env, mtpSessionRecord(session, hs.dcId, tokenFp));
		await mtpClearHandshake(env);
		console.log('[MTProto] 轮 B 登录成功,会话已建立');
		// 同连接内查询 participant
		const participant = await mtpQueryParticipantInCtx(ctx, session, currentChatId, tgid);
		if (participant.authError) { await mtpClearSession(env); return { ok: false, err: MTPROTO_ERR.T_AUTH }; }
		// 占号写回: 查询已使会话级 seqNo 前进(login+查询计数), 覆盖持久化(成败均写回, 绝不回退)
		await mtpSaveSession(env, mtpSessionRecord(session, hs.dcId, tokenFp));
		const joinedAt = participant.ok ? mtpSelectParticipantDate(participant.participant, Math.floor(Date.now() / 1000)) : 0;
		return { ok: true, session, joinedAt };
	} catch (error) {
		console.error('[MTProto] 轮 B 失败:', mtpClassifyError(error).kind);
		await mtpBumpFailure(env);
		return { ok: false, err: mtpClassifyError(error).kind };
	} finally {
		if (ctx && ctx.socket) { try { await ctx.socket.close(); } catch (_) { /* ignore */ } }
	}
}

// 在既有连接上查询 participant(轮 B 复用连接;日常路径新建连接)。
// 链路: ① 解析/复用 channel 真实 access_hash(零 hash 调 channels.getChannels) → ② getParticipant(真 channel hash, user 零 hash)。
async function mtpQueryParticipantInCtx(ctx, session, chatId, tgid) {
	const channelId = mtpChannelIdFromChatId(chatId);
	// ① channel access_hash: 优先会话级缓存(与 auth 会话绑定; 随会话整体清空)
	let channelHash = null;
	if (session.channelCacheId === String(chatId) && session.channelCacheHash) {
		channelHash = BigInt(session.channelCacheHash);
	} else {
		const rc = await mtpRpcCall(ctx, session, mtpSerMethod('channels.getChannels', { channel_id: channelId }));
		if (!rc.ok) {
			const authError = rc.kind === MTPROTO_ERR.T_AUTH;
			if (!authError) console.log('[MTProto] channel access_hash 解析失败(分类=' + rc.kind + ', chatId=' + chatId + ',已忽略)');
			return { ok: false, authError, kind: rc.kind };
		}
		const chats = rc.result && rc.result.chats;
		const ch = Array.isArray(chats)
			? chats.find((x) => x && x._ === 'channel' && String(x.id) === String(channelId) && x.access_hash != null)
			: null;
		if (!ch) {
			console.log('[MTProto] channel access_hash 未取到(chatId=' + chatId + ',已忽略)');
			return { ok: false, authError: false, kind: MTPROTO_ERR.T_RPC };
		}
		channelHash = BigInt(ch.access_hash);
		session.channelCacheId = String(chatId);
		session.channelCacheHash = String(channelHash); // 存字符串; 不打 hash 值本身
		console.log('[MTProto] channel access_hash 已解析(chatId=' + chatId + ')');
	}
	// ② 用真 channel hash 查询( user 侧零 hash)
	const res = await mtpRpcCall(ctx, session, mtpSerMethod('channels.getParticipant', { channel_id: channelId, channel_hash: channelHash, user_id: BigInt(tgid) }));
	if (!res.ok) {
		const authError = res.kind === MTPROTO_ERR.T_AUTH;
		if (!authError) console.log('[MTProto] getParticipant 未取到(分类=' + res.kind + ', tgid=' + tgid + ', code=' + ((res.error && res.error.error_code) || '-') + ', msg=' + ((res.error && res.error.error_message) || '-') + ',已忽略)');
		return { ok: false, authError, kind: res.kind };
	}
	const r = res.result;
	const participant = r && r._ === 'channels.channelParticipant' ? r.participant : null;
	return { ok: true, participant };
}

// ---- 门面:日常查询(会话就绪,新连接) ----
async function mtpQueryDaily(env, session, chatId, tgid) {
	const dc = MTPROTO_DC_LIST.find((d) => d.id === session.dcId) || MTPROTO_DC_LIST[1];
	let ctx = null;
	const startSeq = Number.isInteger(session.seqNo) && session.seqNo >= 0 ? session.seqNo : 0;
	const s = {
		authKey: mtpHexToBytes(session.authKey),
		serverSalt: mtpHexToBytes(session.serverSalt),
		sessionId: mtpHexToBytes(session.sessionId),
		timeOffset: session.timeOffset || 0,
		seqNo: startSeq,
		channelCacheId: session.channelCacheId,   // 复用会话级 channel hash 缓存
		channelCacheHash: session.channelCacheHash
	};
	let clearedSession = false;
	let wroteBack = false;
	try {
		ctx = await mtpConnect(dc);
		const participant = await mtpQueryParticipantInCtx(ctx, s, chatId, tgid);
		if (participant.authError) { await mtpClearSession(env); clearedSession = true; return { ok: false, joinedAt: 0 }; }
		// 占号写回: 无论查询成败, 已发送消息即占用 seq(可能已达服务器), 绝不回退
		session.seqNo = s.seqNo;
		session.channelCacheId = s.channelCacheId;
		session.channelCacheHash = s.channelCacheHash;
		session.lastUsedAt = Math.floor(Date.now() / 1000);
		await mtpSaveSession(env, session);
		wroteBack = true;
		if (!participant.ok) return { ok: false, joinedAt: 0 };
		return { ok: true, joinedAt: mtpSelectParticipantDate(participant.participant, Math.floor(Date.now() / 1000)) };
	} catch (error) {
		console.error('[MTProto] 日常查询失败:', mtpClassifyError(error).kind);
		return { ok: false, joinedAt: 0 };
	} finally {
		// 异常兜底: 消息可能已发出(seq 已占号)但未写回 → 补写(不覆盖已清会话)
		if (!wroteBack && !clearedSession && s.seqNo > startSeq) {
			try {
				const cur = await mtpLoadSession(env);
				if (cur && cur.sessionId === session.sessionId) {
					cur.seqNo = s.seqNo;
					cur.channelCacheId = s.channelCacheId;
					cur.channelCacheHash = s.channelCacheHash;
					cur.lastUsedAt = Math.floor(Date.now() / 1000);
					await mtpSaveSession(env, cur);
				}
			} catch (_) { /* ignore */ }
		}
		if (ctx && ctx.socket) { try { await ctx.socket.close(); } catch (_) { /* ignore */ } }
	}
}

// channelId 推导: -100xxxxxxxxxx → 去 " -100" 前缀得 MTProto channel_id
function mtpChannelIdFromChatId(chatId) {
	const s = String(chatId);
	if (s.startsWith('-100')) return BigInt(s.slice(4));
	return BigInt(s.replace('-', ''));
}

// 日期甄别(2025-10 修订, 原 D6):channelParticipant / channelParticipantSelf / channelParticipantAdmin /
// channelParticipantBanned 的 date 均视为入群时间; Creator(无 date 字段)不取; 0 < date <= now+60 才有效。
// D6 修订依据: channelParticipantBanned.date 官方语义 = "When did the user join the group"(加入群组时间);
//   left(是否已离开) 与 banned_rights(限制权限) 均不影响 date 语义; 用户实测与同类 bot 结果一致。
function mtpSelectParticipantDate(participant, nowSec) {
	if (!participant) return 0;
	const t = participant._;
	if (t !== 'channelParticipant' && t !== 'channelParticipantSelf' && t !== 'channelParticipantAdmin' && t !== 'channelParticipantBanned') return 0;
	const date = Number(participant.date) || 0;
	if (date > 0 && date <= nowSec + 60) return date;
	return 0;
}

// ---- 唯一门面:状态机编排 + 全 try/catch 兜底 + 补写库 ----
// 返回 { status:'ready'|'initializing'|'unavailable', joinedAt }
async function mtpResolveJoinedAtForCheck(env, currentChatId, tgid) {
	try {
		if (!mtpIsAvailable(env)) return { status: 'unavailable', joinedAt: 0 };
		const sockets = await mtpGetSockets();
		if (!sockets) return { status: 'unavailable', joinedAt: 0 };
		const now = Math.floor(Date.now() / 1000);

		// 1) 会话就绪 → 日常查询
		const session = await mtpLoadSession(env);
		if (session) {
			const fp = await mtpTokenFingerprint(env);
			if (session.tokenFp && session.tokenFp !== fp) {
				// token/api 变更 → 清会话重建
				await mtpClearSession(env);
			} else {
				const r = await mtpQueryDaily(env, session, currentChatId, tgid);
				if (r.ok && r.joinedAt > 0) {
					await dbBackfillUserGroupJoinedAt(env, tgid, currentChatId, r.joinedAt);
					return { status: 'ready', joinedAt: r.joinedAt };
				}
				return { status: 'ready', joinedAt: 0 };
			}
		}

		// 2) 无会话 → 读握手状态
		let hs = await mtpLoadHandshake(env);
		if (hs && hs.stage === 'cooldown') {
			if ((hs.cooldownUntil || 0) > now) return { status: 'unavailable', joinedAt: 0 };
			await mtpClearHandshake(env);
			hs = null;
		}

		// 3) DC 迁移 → 在目标 DC 用 p_q_inner_data_dc 重做轮 A
		if (hs && hs.stage === 'migrate' && hs.nextDcId) {
			const nextDcId = hs.nextDcId;
			await mtpClearHandshake(env);
			const ra = await mtpHandshakeRoundA(env, nextDcId);
			return ra.ok ? { status: 'initializing', joinedAt: 0 } : { status: 'unavailable', joinedAt: 0 };
		}

		// 4) 无握手 → 做轮 A(单连接内完成 DH)
		if (!hs || hs.stage !== 'round_a_done') {
			const ra = await mtpHandshakeRoundA(env);
			return ra.ok ? { status: 'initializing', joinedAt: 0 } : { status: 'unavailable', joinedAt: 0 };
		}

		// 5) 握手就绪 → 做轮 B(算 auth_key + 登录 + 查询)
		const rb = await mtpHandshakeRoundB(env, tgid, currentChatId);
		if (rb.ok && rb.joinedAt > 0) {
			await dbBackfillUserGroupJoinedAt(env, tgid, currentChatId, rb.joinedAt);
			return { status: 'ready', joinedAt: rb.joinedAt };
		}
		if (rb.ok) return { status: 'ready', joinedAt: 0 };
		if (rb.migrating) return { status: 'initializing', joinedAt: 0 };
		return { status: 'initializing', joinedAt: 0 };
	} catch (error) {
		console.error('[MTProto] 补录异常(已忽略):', error && error.message);
		return { status: 'unavailable', joinedAt: 0 };
	}
}

// ---- DB 层新增函数(只增不改,元素不存在绝不建档) ----
// 只读:返回某用户在某群的元素存在性与 joinedAt(用于 D2 区分"元素不存在"与"joinedAt<=0")。
async function dbGetUserGroupJoinedAtState(env, tgid, chatId) {
	if (!hasDb(env)) return { exists: false, joinedAt: 0 };
	try {
		const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(String(tgid)).first();
		if (!row || !row.active_group_ids) return { exists: false, joinedAt: 0 };
		const groups = parseActiveGroups(row.active_group_ids);
		const found = groups.find((g) => g.id === String(chatId));
		if (!found) return { exists: false, joinedAt: 0 };
		return { exists: true, joinedAt: Number.isInteger(found.joinedAt) && found.joinedAt > 0 ? found.joinedAt : 0 };
	} catch (error) {
		console.error('[DB] 读取群元素状态失败:', error && error.message);
		return { exists: false, joinedAt: 0 };
	}
}

// 只增不改核心:仅当元素存在且 joinedAt<=0 且传入为正整数时更新该元素 joinedAt;status 原样保留;绝不建档。
async function dbBackfillUserGroupJoinedAt(env, tgid, chatId, joinedAt) {
	if (!hasDb(env)) return false;
	const ts = Number(joinedAt);
	if (!Number.isInteger(ts) || ts <= 0) return false;
	const tgidStr = String(tgid);
	const chatIdStr = String(chatId);
	try {
		const row = await env.DB.prepare('SELECT active_group_ids FROM users WHERE tgid = ?').bind(tgidStr).first();
		if (!row || !row.active_group_ids) return false; // 无行 → 不建档
		const groups = parseActiveGroups(row.active_group_ids);
		const idx = groups.findIndex((g) => g.id === chatIdStr);
		if (idx < 0) return false; // 元素不存在 → 不建档
		if (Number.isInteger(groups[idx].joinedAt) && groups[idx].joinedAt > 0) return false; // 只增不改
		groups[idx].joinedAt = ts; // status / speakCount 原样保留(仅改 joinedAt)
		await env.DB.prepare(
			`INSERT INTO users (tgid, active_group_ids, created_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(tgid) DO UPDATE SET active_group_ids = excluded.active_group_ids`
		).bind(tgidStr, JSON.stringify(groups), Math.floor(Date.now() / 1000)).run();
		return true;
	} catch (error) {
		console.error('[DB] 补写入群时间失败:', error && error.message);
		return false;
	}
}

// ---- 后台任务:/check 占位后循环推进补录, 完成后二次编辑消息补上入群时间 ----
// 由调用方经 ctx.waitUntil 注册; 内部全 try/catch, 永不抛错、永不阻断。
// 结束态: ready&joinedAt>0 → 入群时间行; 其余(含 unavailable/deadline/异常) → MTPROTO_FAILED_LINE。
// 替换保持单行行数不变, 不触碰其它内容与 ├/└ 树形结构(不要用删行/改前缀方案)。
async function mtpRunJoinedAtBackfillTask(env, params) {
	const { editChatId, editMessageId, queryChatId, tgid, baseText, replyMarkup } = params || {};
	if (!editChatId || !editMessageId || !baseText || baseText.indexOf(MTPROTO_QUERYING_LINE) < 0) return;
	const startedAt = Date.now();
	let final = { status: 'unavailable', joinedAt: 0 };
	try {
		for (let step = 0; step < MTPROTO_BG_MAX_STEPS; step++) {
			if (Date.now() - startedAt > MTPROTO_BG_DEADLINE_MS) break;
			const r = await mtpResolveJoinedAtForCheck(env, queryChatId, tgid);
			if (r) final = { status: r.status, joinedAt: r.joinedAt || 0 };
			if (!r || r.status !== 'initializing') break;
		}
	} catch (error) {
		console.error('[MTProto] 后台补录异常(已忽略):', error && error.message);
	}
	const newLine = (final.status === 'ready' && final.joinedAt > 0)
		? `📅<b>入群时间</b>: ${formatTimestamp(final.joinedAt).slice(0, 16)}（${formatRelativeTime(final.joinedAt)}）`
		: MTPROTO_FAILED_LINE;
	const newText = baseText.replace(MTPROTO_QUERYING_LINE, newLine);
	try {
		await editMessageText(editChatId, editMessageId, newText, replyMarkup);
		console.log(`[MTProto] 后台补录完成: status=${final.status}, joinedAt=${final.joinedAt > 0 ? '有' : '无'}`);
	} catch (error) {
		console.error('[MTProto] 后台补录编辑消息失败(已忽略):', error && error.message);
	}
}
// [MTPROTO-END]

async function buildBanlistCheckResponse(tgidToCheck, options = {}) {
	// 1. 查询 gkybot
	let banlistData = { success: false, banned: false, error: '未执行查询' };
	try {
		const banlistResult = await handleBanlist(tgidToCheck);
		banlistData = JSON.parse(banlistResult);
	} catch (error) {
		banlistData = { success: false, banned: false, error: error.message };
	}

	// 1.5 同步 GKY 黑名单状态到数据库(后期备用:可按 is_gky_blacklisted 筛选全量清单);
	//     仅查询成功且 DB 已就绪时更新,查询失败不覆盖原状态
	if (isDbReady(options.env) && banlistData.success) {
		await dbSetGkyBlacklistStatus(options.env, tgidToCheck, Boolean(banlistData.banned));
	}

	// 2. 查询联网黑名单(主群事件写入的 is_blacklisted;数据库版可返回封禁原因/时间/操作人,供下方展示)
	let isLocalBlacklisted = false;
	let localBlacklistInfo = null;
	if (options.env) {
		const blacklistCheck = await checkBlacklist(tgidToCheck, options.env);
		isLocalBlacklisted = blacklistCheck.isBlacklisted;
		// 任一审计字段(原因/时间/操作人)存在即构建明细对象,避免未来只落 banned_by 的写入路径丢失明细
		if (blacklistCheck.banReason || blacklistCheck.bannedAt || blacklistCheck.bannedBy) {
			localBlacklistInfo = {
				banReason: blacklistCheck.banReason,
				bannedAt: blacklistCheck.bannedAt,
				// 操作人 tgid(KV 版/未命中分支无此字段 → undefined,兜底为空串)
				bannedBy: blacklistCheck.bannedBy || ''
			};
		}
	}

	const isBannedAnywhere = (banlistData.success && banlistData.banned) || isLocalBlacklisted;

	let responseMessage = '';
	if (isBannedAnywhere) {
		// #封禁查询 作为话题标签(Telegram 中 #+连续字符即 tag),管理员可按标签检索历史封禁查询记录
		responseMessage += `🔍 <b>#封禁查询结果</b>\n\n`;
	} else {
		responseMessage += `✅ <b>#封禁查询结果</b>\n\n`;
	}

	if (options.targetUser) {
		responseMessage += `👤 <b>用户:</b> ${formatUserMention(options.targetUser) || `<code>${escapeHtml(tgidToCheck)}</code>`}\n`;
	}
	// TGID 用 <code> 包裹(长按可复制纯数字),替代此前的 <a href="tg://user?id=..."> 链接;
	// 用户反馈:管理员核对 TGID 时直接长按复制比"点击链接展开用户信息"更顺手。
	responseMessage += `📋 <b>TGID:</b> <code>${escapeHtml(tgidToCheck)}</code>\n\n`;

	// 当前群组状态(2026-09-23 新增):仅"群内 /check"场景输出(私聊场景无"当前群"语义,多主群会导致状态歧义)。
	// 判定来源 = options.chatInfo(由调用方传入当前会话所在群 chat 对象),以 getChatMember 实时结果为准;
	// DB 本地记录(dbGetUserGroupStatus)仅作辅助明细,避免实时状态与本地记录不一致时误导管理员。
	// 位置:TGID 行与联网黑名单区块之间,既紧随用户标识便于横向核对,又不打乱既有两个黑名单区块的相对顺序。
	// [MTProto] 后台补录待办:构建响应时同步判定得到(无网络);非 null 时调用方经 ctx.waitUntil 注册后台任务。
	let mtpPending = null;
	if (options.chatInfo) {
		const currentChatId = options.chatInfo.id;
		// 2026-11-25:探测层改为返回 { status, mutedUntil },此处对"字符串 / 对象"两种返回形态都兼容
		// (QA 沙箱桩历史上直接返回状态字符串,旧返回形态不得被打破;非对象一律按字符串处理,
		//  mutedUntil 缺失/非有限时按 0 = 永久禁言兜底,与"接口未给出解禁时间"语义一致)。
		// liveStatus 变量名保持不变,下方 dbGetUserGroupStatus 比对逻辑继续使用,零改动。
		const liveProbe = await resolveUserGroupStatusInChat(currentChatId, tgidToCheck);
		const liveStatus = (liveProbe && typeof liveProbe === 'object') ? liveProbe.status : liveProbe;
		const liveMutedUntil = (liveProbe && typeof liveProbe === 'object' && Number.isFinite(liveProbe.mutedUntil)) ? liveProbe.mutedUntil : 0;
		// DB 本地记录:仅在与实时状态不同且确实存在记录时,作为提示明细附在状态行下
		let statusNote = '';
		if (options.env) {
			const recordedStatus = await dbGetUserGroupStatus(options.env, tgidToCheck, currentChatId);
			if (recordedStatus && recordedStatus !== liveStatus) {
				statusNote = `💾<b>本地记录</b>: ${escapeHtml(describeCurrentChatStatus(recordedStatus).label)}（与实时状态不一致，以实时为准）`;
			}
		}
		// 入群时间(2026-10-13 新增):仅当 DB 已就绪且能读到本群 joinedAt>0 时展示该行;
		// 语义 = 用户在"当前群"的最近一次入群时间戳(秒级,以 UTC+8 展示),附相对时长便于管理员快速判读。
		// 无记录 / 字段异常 / env 缺失 → 不展示该行,也不加任何兜底文案(不做"入群时间: 未知")。
		let joinedAtSec = 0;
		if (options.env) {
			joinedAtSec = await dbGetUserGroupJoinedAt(options.env, tgidToCheck, currentChatId);
		}
		// [MTProto] 增量:元素存在且 joinedAt<=0 时,输出占位行并由调用方经 ctx.waitUntil 后台补录;
		// 本处只做同步可用性判定(无网络);通道不可用 → 逐字静默,不启动后台
		if (options.env && joinedAtSec <= 0) {
			try {
				const elemState = await dbGetUserGroupJoinedAtState(options.env, tgidToCheck, currentChatId);
				if (elemState && elemState.exists && mtpIsAvailable(options.env)) {   // D2:元素不存在 → 不触发
					const sockets = await mtpGetSockets();
					if (sockets) mtpPending = { currentChatId, tgid: tgidToCheck };
				}
			} catch (error) {
				console.error('[MTProto] /check 占位判定异常(已忽略):', error?.message);
			}
		}
		const described = describeCurrentChatStatus(liveStatus, { untilDate: liveMutedUntil });
		responseMessage += `🧭 <b>当前群组状态:</b> ${described.icon} <b>${described.label}</b>\n`;
		// 树形层级排版(与下方"联网黑名单"区块完全同手法):明细行先收集进数组再统一挂靠在状态行下,
		// 非末行前缀 " ├ "、末行前缀 " └ ";顺序 = 状态说明 desc → 入禁言细分(类型/解禁时间,仅禁言态)
		// → 入群时间(仅 joinedAtSec>0)→ 本群发言 → 本地记录 statusNote。
		// 仅 desc 单行时仍输出 " └ "(与改造前一致),向后兼容既有输出。
		const statusDetailLines = [escapeHtml(described.desc)];
		// 2026-11-25 新增:禁言态细分行(🔒/⏱ 永久禁言、⏰ 解禁时间),位置固定在 desc 之后、入群时间之前。
		// 行内容全部由代码生成(常量中文 + 数字),无用户可控文本,按项目既有惯例不做 escapeHtml
		//(否则 <b> 会被转义成 &lt;b&gt;,加粗失效)。非禁言态 detailLines 为空数组 → 本行不产生任何输出。
		if (Array.isArray(described.detailLines)) statusDetailLines.push(...described.detailLines);
		if (joinedAtSec > 0) {
			// 该行内容全部由代码生成(数字 + 固定中文),无用户可控文本,故无需 escapeHtml;
			// 格式:📅<b>入群时间</b>: YYYY-MM-DD HH:MM（相对时长）—— 加粗在 label、冒号半角+空格、时长无空格、括号全角。
			statusDetailLines.push(`📅<b>入群时间</b>: ${formatTimestamp(joinedAtSec).slice(0, 16)}（${formatRelativeTime(joinedAtSec)}）`);
		} else if (mtpPending) {
			// [MTProto] 存在但 joinedAt<=0 且通道可用 → 占位行(与入群时间行同位置;后台完成后 editMessageText
			// 逐字替换本行, 行数恒为 1, 不增删行、不改 ├/└ 前缀, 树形结构稳定)。
			statusDetailLines.push(MTPROTO_QUERYING_LINE);
		}
		// 本群发言次数(2026-10 新增):仅当本群元素存在且能读到 speakCount(返回非 null)时展示该行,
		// 无记录/未找到/字段非法 → 整行不输出(不做"本群发言: 未知"兜底)。
		// 位置 = 入群时间行(或 MTProto 占位行)之后、本地记录行之前,不改动既有 ├/└ 树形逻辑。
		// 行内容全部由代码生成(非负整数 + 固定中文),无用户可控文本,故无需 escapeHtml;
		// 格式:💬<b>本群发言</b>: N 次 —— 加粗在 label、冒号半角+空格,与入群时间行风格一致。
		if (options.env) {
			const speakCount = await dbGetUserGroupSpeakCount(options.env, tgidToCheck, currentChatId);
			if (speakCount !== null) {
				statusDetailLines.push(`💬<b>本群发言</b>: ${speakCount} 次`);
			}
		}
		if (statusNote) {
			statusDetailLines.push(statusNote);
		}
		statusDetailLines.forEach((line, i) => {
			responseMessage += `${i === statusDetailLines.length - 1 ? ' └ ' : ' ├ '}${line}\n`;
		});
		responseMessage += '\n';
	}

	// 联网黑名单状态(数据库版可附带封禁原因与时间;KV 版仅 ID 数组,无原因字段)
	// 2026-09-06 用户定版:联网黑名单区块排在 GKY黑名单 之前
	if (options.env) {
		if (isLocalBlacklisted) {
			responseMessage += `🛡️ <b>联网黑名单:</b> 🚫 <b>已封禁</b>\n`;
			// 树形层级排版:明细行先收集进数组再统一挂靠在"联网黑名单"状态行下,最后一行用 └ 收尾
			// 明细行(操作人/方式/日期),每行仅在对应数据存在时收集,全部缺失则不输出任何树形行:
			//   - 操作人:bannedBy(操作人 TGID)经 getChat 反查姓名(旧数据 bannedBy 为空 → 整行不收集);
			//   - 封禁方式:兼容旧数据中可能残留的命令后缀(如 '管理员封禁(/ban)'/'管理员封禁(/spam)'),
			//     展示前剥掉,确保在主群 /check 公开回复里普通成员看不到具体命令提示;
			//     新写入通过 DB_BAN_REASON_MAP 已是干净文案;
			//   - 封禁日期:formatTimestamp 取 "YYYY-MM-DD HH:MM"。
			const detailLines = [];
			if (localBlacklistInfo?.bannedBy) {
				detailLines.push(`👤 <b>封禁操作:</b> ${await getBanOperatorLabel(localBlacklistInfo.bannedBy)}`);
			}
			const rawReason = localBlacklistInfo?.banReason ? escapeHtml(localBlacklistInfo.banReason) : '';
			const reason = rawReason.replace(/\s*\(\/\w+\)\s*$/, '');
			if (reason) {
				detailLines.push(`🚫 <b>封禁方式:</b> ${reason}`);
			}
			const ts = localBlacklistInfo?.bannedAt;
			const tsStr = ts && ts > 0 ? formatTimestamp(ts).slice(0, 16) : ''; // YYYY-MM-DD HH:MM
			if (tsStr) {
				detailLines.push(`📅 <b>封禁日期:</b> ${tsStr}`);
			}
			detailLines.forEach((line, i) => {
				responseMessage += `${i === detailLines.length - 1 ? ' └ ' : ' ├ '}${line}\n`;
			});
		} else {
			responseMessage += `🛡️ <b>联网黑名单:</b> ✅ 正常\n`;
		}
	} else {
		responseMessage += `🛡️ <b>联网黑名单:</b> ⚠️ 未检查 (未配置KV/D1存储)\n`;
	}

	// 联网黑名单区块与 GKY黑名单区块之间空行分隔(两棵树并列时视觉分组)
	responseMessage += '\n';

	// GKY黑名单状态(2026-09-06 用户定版:"GKYbot 库"更名"GKY黑名单";已封禁时明细树形挂靠在状态行下)
	if (banlistData.success) {
		if (banlistData.banned) {
			responseMessage += `🌐 <b>GKY黑名单:</b> 🚫 <b>已封禁</b>\n`;
			// 2026-10-15 用户定版:副群隐藏 GKY 明细树(options.hideGkyDetails=true 时只保留上方布尔结论行,
			// 跳过整段明细构建与输出,含 getChatInfoFromId 调用);缺省 falsy → 主群/私聊旧行为逐字不变。
			if (!options.hideGkyDetails) {
				// 树形层级排版:明细行(ChatID/MsgID/日期/原因/内容)先收集进数组再统一挂靠,每行仅在对应数据存在时收集
				const gkyDetailLines = [];
				if (banlistData.chatId) {
					const chatInfo = await getChatInfoFromId(banlistData.chatId);
					let chatLine = `💬 <b>ChatID:</b> <code>${escapeHtml(banlistData.chatId)}</code>`;
					if (chatInfo && chatInfo.title) {
						chatLine += chatInfo.link
							? ` (<a href="${escapeHtml(chatInfo.link)}">${escapeHtml(chatInfo.title)}</a>)`
							: ` (${escapeHtml(chatInfo.title)})`;
					}
					gkyDetailLines.push(chatLine);
				}
				if (banlistData.msgId) gkyDetailLines.push(`📨 <b>MsgID:</b> <code>${escapeHtml(banlistData.msgId)}</code>`);
				// recordedDate 规范化为 "YYYY-MM-DD HH:MM"(formatGkyRecordedDate 提取失败时原样返回原始串)
				const gkyRecordedDate = formatGkyRecordedDate(banlistData.recordedDate);
				if (gkyRecordedDate) gkyDetailLines.push(`📅 <b>封禁日期:</b> ${escapeHtml(gkyRecordedDate)}`);
				if (banlistData.reason) gkyDetailLines.push(`⚠️ <b>封禁原因:</b> ${escapeHtml(banlistData.reason)}`);
				if (banlistData.info) gkyDetailLines.push(`📝 <b>封禁内容:</b> <tg-spoiler>${escapeHtml(banlistData.info)}</tg-spoiler>`);
				gkyDetailLines.forEach((line, i) => {
					responseMessage += `${i === gkyDetailLines.length - 1 ? ' └ ' : ' ├ '}${line}\n`;
				});
			}
		} else {
			responseMessage += `🌐 <b>GKY黑名单:</b> ✅ 正常\n`;
		}
	}
	// 查询失败(!banlistData.success)时整块静默:不输出任何 GKY 相关字样,避免误导管理员

	if (!options.includeReviewAction) {
		return { text: responseMessage, mtpPending };
	}

	const inlineKeyboard = [];

	// 分组排版:解封入口文案先收集进 actionLines,最后统一输出"分组线 + 各行",任一存在才输出分组线
	const actionLines = [];

	// GKYbot 解封操作
	if (banlistData.success && banlistData.banned) {
		const 黑白名单 = GROUP_ID_SET.includes(String(banlistData.chatId)) ? '移出黑名单' : '添加白名单';
		const copyText = `GKYbotSave\n${banlistData.tgid}`;
		if (options.actionInCurrentChat) {
			actionLines.push(`👉 <b>${黑白名单} (GKYbot)</b>：在本群发送下方复制的代码`);
		} else {
			// 私聊场景:列出全部主群入口(多主群时用顿号分隔)。
			// 2026-09-04 用户定版:群名一律做成链接(formatMainGroupsNamesHint,公开群 <a href="https://t.me/xxx">群名</a>,
			// 私有群/fallback 回退 群名<code>(chatId)</code>),替代旧版裸 @username 列表(formatMainGroupsHint)。
			// listMainGroupInfos 复用 getChatInfoCached 永久缓存(0 额外请求);管理员点击群名即可跳转回任一主群发送代码。
			const mainGroupInfos = await listMainGroupInfos(options.env);
			actionLines.push(`👉 <b>${黑白名单} (GKYbot)</b>：返回 ${formatMainGroupsNamesHint(mainGroupInfos)} 发送下方复制的代码`);
		}
		inlineKeyboard.push([{ text: `📋 点击复制 ${黑白名单} 代码`, copy_text: { text: copyText } }]);
	}

	// 本地 KV 解封操作
	if (isLocalBlacklisted) {
		actionLines.push(`👉 解除<b>联网黑名单</b>：发送下方复制的解封命令`);
		inlineKeyboard.push([{ text: `📋 点击复制 联网解封 命令`, copy_text: { text: `/unban ${tgidToCheck}` } }]);
	}

	// 统一输出解封操作分组(仅在有入口文案时拼分组线,避免空分组)
	if (actionLines.length > 0) {
		responseMessage += `\n━━━━━━ 解封操作 ━━━━━━\n`;
		responseMessage += actionLines.join('\n') + '\n';
	}

	const replyMarkup = inlineKeyboard.length > 0 ? { inline_keyboard: inlineKeyboard } : undefined;

	return {
		text: responseMessage,
		replyMarkup,
		mtpPending
	};
}

const BOT_MODERATION_LOG_LABELS = {
	'new-members:found': '检测到新成员入群消息',
	'skip:new-members-not-target-chat': '跳过：新成员消息不在任一主群',
	'skip:new-member-without-id': '跳过：新成员缺少用户 ID，无法处理',
	'skip:new-member-not-blacklisted': '跳过：新入群普通用户不在联网黑名单，正常放行',
	'skip:new-member-self': '跳过：新成员是当前机器人自己',
	'new-member-admin-status': '已查询新入群机器人在群里的身份',
	'skip:new-member-admin-status-check-failed': '跳过：无法确认新入群机器人是否为管理员，为避免误伤不处理',
	'skip:new-member-admin-bot': '跳过：新入群机器人是群管理员',
	'action:mute-new-bot:start': '开始处理：禁言新入群的非管理员机器人',
	'action:mute-new-bot:success': '处理成功：已禁言新入群的非管理员机器人',
	'action:mute-new-bot:failed': '处理失败：禁言新入群机器人失败',
	'action:ban-blacklisted-new-member:start': '开始处理：封禁新入群的黑名单用户',
	'action:ban-blacklisted-new-member:success': '处理成功：已封禁新入群的黑名单用户',
	'action:ban-blacklisted-new-member:failed': '处理失败：封禁新入群的黑名单用户失败',
	'skip:no-message-from': '跳过：消息没有 from 字段，无法按普通用户消息处理',
	'skip:self-bot-id-missing': '跳过：无法获取当前机器人的 ID，为避免误伤不处理',
	'telegram-api:restrictChatMember:response': 'Telegram接口返回：禁言'
};

function logBotModeration(step, details = {}) {
	const label = BOT_MODERATION_LOG_LABELS[step] || step;

	try {
		console.log(`[机器人风控] ${label}: ${JSON.stringify(details)}`);
	} catch (error) {
		console.log(`[机器人风控] ${label}: 日志详情序列化失败：${error.message}`);
	}
}

function getMessageLogInfo(message) {
	const sender = message?.from;
	const chat = message?.chat;

	return {
		消息ID: message?.message_id,
		聊天ID: chat?.id,
		聊天类型: chat?.type,
		配置GROUP_ID: GROUP_ID,
		配置GROUP_ID_SET: GROUP_ID_SET,
		发送者ID: sender?.id,
		发送者用户名: sender?.username,
		发送者昵称: sender?.first_name,
		发送者是否机器人: sender?.is_bot,
		文本预览: typeof message?.text === 'string' ? message.text.slice(0, 80) : null
	};
}

function getNewMemberLogInfo(message, member) {
	return {
		...getMessageLogInfo(message),
		新成员ID: member?.id,
		新成员用户名: member?.username,
		新成员昵称: member?.first_name,
		新成员是否机器人: member?.is_bot
	};
}

// 处理 chat_member 类型的 update(成员状态变化;Bot API 7.2+,需 setWebhook allowed_updates 订阅 chat_member)。
// 背景:大群/隐藏成员列表等场景下 Telegram 不发送 new_chat_members 服务消息(社区验证事实),
//       chat_member 是官方推荐的可靠替代——"验证新用户"类机器人均依赖它。
// 判定「新加入」:old_chat_member.status 为 left(此前不在群)、new_chat_member.status 为 member/restricted(现已进群),
//       且成员为真人(is_bot 跳过,与入群建档/查杀"只处理真人"口径一致);其余状态变化(离开/禁言/权限等)静默忽略。
// 命中则转换为一则虚拟的 new_chat_members 消息,复用 handleNewChatMemberBots 全链路
//       (建档 + joinedAt + 非主群联网查杀 + 主群本地黑名单拦截),与真实服务消息完全同路径。
// 幂等:极少数双事件场景(服务消息与 chat_member 同时到达)重复执行亦无副作用——DB 侧均为 upsert(仅重复刷新 joinedAt);
//       容错:整函数 try/catch,异常只记日志,保证 webhook 始终正常响应。
async function handleChatMemberUpdate(chatMemberUpdate, env) {
	try {
		const chat = chatMemberUpdate?.chat;
		const oldMember = chatMemberUpdate?.old_chat_member;
		const newMember = chatMemberUpdate?.new_chat_member;
		const user = newMember?.user;
		if (!chat || !user) return;
		const wasAbsent = oldMember?.status === 'left';
		const isJoinedNow = newMember?.status === 'member' || newMember?.status === 'restricted';
		if (!wasAbsent || !isJoinedNow || user.is_bot) return;
		console.log(`[进群消息] 收到入群事件(chat_member): 群="${chat.title || ''}"(${chat.id}), 新成员: ${user.id}(${user.first_name || ''}${user.username ? '@' + user.username : ''})`);
		await handleNewChatMemberBots({
			chat,
			from: chatMemberUpdate.from || user,
			date: chatMemberUpdate.date,
			new_chat_members: [user]
		}, env);
	} catch (error) {
		console.error('[进群消息] chat_member 处理异常:', error.message);
	}
}

async function handleNewChatMemberBots(message, env) {
	const chat = message.chat;
	const newMembers = message.new_chat_members;

	if (!Array.isArray(newMembers) || newMembers.length === 0) {
		return false;
	}

	logBotModeration('new-members:found', {
		...getMessageLogInfo(message),
		新成员数量: newMembers.length,
		成员: newMembers.map((m) => `${m?.id ?? '?'}${m?.is_bot ? '(bot)' : ''}`).join(', ')
	});

	if (!chat || !isMainGroup(chat.id)) {
		logBotModeration('skip:new-members-not-target-chat', getMessageLogInfo(message));
		// 非主群群聊:若 bot 是当前群管理员(且具备限制成员权限)→ 对入群真人成员执行
		// "联网黑名单自动查杀"(bot 身份/权限在函数内部判断,不满足则整群跳过,不误伤)。
		try {
			await handleNetworkBlacklistKill(chat, newMembers, env);
		} catch (error) {
			console.error('[机器人风控] 联网查杀(入群)异常:', error.message);
		}
		// 入群即时建档 + 记录入群时间(非主群):为新入群真人成员建档,不依赖其后续发言,并刷新"最近一次入群时间戳"。
		// 置于查杀之后:无记录用户仍由查杀 record 分支先建档,本函数读到已有记录即按"只增不改"刷新 joinedAt(查杀行为逐字不变);
		// 同时覆盖"bot 非本群管理员"(查杀整群跳过)的群。守卫 isDbReady(env) && chat,逐人只处理真人。
		if (isDbReady(env) && chat) {
			for (const member of newMembers) {
				if (!member || member.is_bot) continue;
				if (member.id === undefined || member.id === null) continue;
				// 建档/刷时间的观测日志由 ensureUserRecordOnJoin 内部统一输出(首次建档/已存在/写入失败三类)
				await ensureUserRecordOnJoin(env, member.id, chat.id);
			}
		} else {
			console.log('[入群建档] 跳过: 数据库未就绪(未绑定 D1),无法为入群成员建档');
		}
		return true;
	}

	const currentBotId = await getBotId();
	if (!currentBotId) {
		logBotModeration('skip:self-bot-id-missing', getMessageLogInfo(message));
		return true;
	}

	for (const member of newMembers) {
		const logInfo = getNewMemberLogInfo(message, member);

		if (!member?.is_bot) {
			// 普通用户入群:检查本地 KV 黑名单,命中则立即封禁踢出(封禁语义闭环)。
			// checkBlacklist 仅读 env.KV(无外部 API 阻塞),开销可接受。
			if (!member?.id) {
				logBotModeration('skip:new-member-without-id', logInfo);
				continue;
			}
			// 入群即时建档 + 记录入群时间(主群):为新入群真人成员立即建档,不依赖其后续发言;
			// 同时写入"最近一次入群时间戳"(joinedAt,秒级),只有"进群消息"会触发该时间更新。
			// 本群已有记录时 status 原样保留(只增不改);命中本地黑名单者随后被封禁覆写为"封禁",最终状态正确。
			// 建档/刷时间的观测日志由 ensureUserRecordOnJoin 内部统一输出(首次建档/已存在/写入失败三类)
			await ensureUserRecordOnJoin(env, member.id, chat.id);
			try {
				const blacklistCheck = await checkBlacklist(member.id, env);
				if (blacklistCheck.isBlacklisted) {
					logBotModeration('action:ban-blacklisted-new-member:start', logInfo);
					await banUserPermanently(chat.id, member.id);
					logBotModeration('action:ban-blacklisted-new-member:success', logInfo);
					// 入群拦截封禁成功 → 标记该用户在本群(当前主群)状态为"封禁"
					await markUserGroupStatus(env, member.id, GROUP_MEMBER_STATUS.BANNED, chat.id);
				} else {
					logBotModeration('skip:new-member-not-blacklisted', logInfo);
				}
			} catch (error) {
				logBotModeration('action:ban-blacklisted-new-member:failed', {
					...logInfo,
					错误: error.message
				});
			}
			continue;
		}

		if (member.id.toString() === currentBotId.toString()) {
			logBotModeration('skip:new-member-self', {
				...logInfo,
				当前机器人ID: currentBotId
			});
			continue;
		}

		let isAdmin = false;
		try {
			// 新入群 bot 在"当前主群"的身份(per-chat 查询,不再依赖单一 GROUP_ID 单群封装)
			isAdmin = await checkIfUserIsAdminInChat(member.id, chat.id);
			logBotModeration('new-member-admin-status', {
				...logInfo,
				是否管理员: isAdmin
			});
		} catch (error) {
			logBotModeration('skip:new-member-admin-status-check-failed', {
				...logInfo,
				错误: error.message
			});
			continue;
		}

		if (isAdmin) {
			logBotModeration('skip:new-member-admin-bot', logInfo);
			continue;
		}

		try {
			logBotModeration('action:mute-new-bot:start', logInfo);
			await muteChatMember(chat.id, member.id);
			logBotModeration('action:mute-new-bot:success', logInfo);
		} catch (error) {
			logBotModeration('action:mute-new-bot:failed', {
				...logInfo,
				错误: error.message
			});
		}
	}

	return true;
}

// 新人入群关键词拦截(仅主群,2026-10 新增):判断当前消息是否需要"按可疑广告账号自动禁言"。
// 触发条件(必须全部满足):
//   a) 群聊(group/supergroup)且为本机器人管理的主群(isMainGroup);
//   b) 本群发言次数 speakCount ∈ [1, 2](入群后前 2 条消息,由 recordUserActivity 返回值提供);
//   c) 文本取 message.text,为空取 message.caption;命中 JOIN_BAN_KEYWORD_PATTERN 编译出的正则;
//   d) 发送者不是本主群管理员(checkIfUserIsAdminInMainGroup 为 false);
//   e) 本群记录状态不是 白名单 / 禁言 / 封禁(避免重复处罚 + 白名单豁免);无记录(null)视为可处理;
//   f) 入群时间守卫:joinedAt > 0 且 now - joinedAt <= JOIN_BAN_KEYWORD_MAX_JOIN_AGE_SECONDS;
//      joinedAt === 0(未知)或已超窗口 → 不触发(防"存量老用户计数从 0 起算"被误封)。
// 处罚动作(muteChatMember → 写"禁言"状态 → reply 提示)按顺序执行,try/catch 包住,失败只记日志不抛错。
// 返回 true 表示"本函数已消费该消息"(命中并处理 / 命中但处罚分支已给出结论),调用方应 return 终止后续流程;
// 返回 false 表示未命中,继续走既有流程。
async function handleJoinBanKeyword(message, env, activityInfo) {
	const chat = message?.chat;
	const from = message?.from;
	if (!chat || !from) return false;
	// a) 群聊 + 本群是主群
	if (chat.type !== 'group' && chat.type !== 'supergroup') return false;
	const chatId = chat.id;
	const userId = from.id;
	if (chatId === undefined || chatId === null) return false;
	if (userId === undefined || userId === null) return false;
	if (!isMainGroup(chatId)) return false;
	// b) 发言次数守卫:仅入群后前 2 条消息(1 或 2 次)
	const speakCount = Number.isInteger(activityInfo?.speakCount) && activityInfo.speakCount > 0
		? activityInfo.speakCount
		: 0;
	if (speakCount < 1 || speakCount > 2) return false;
	// 正则未编译成功(配置非法且默认规则也失败)→ 功能禁用,不触发
	const regex = joinBanKeywordRegex;
	if (!regex) return false;
	// c) 文本命中:优先 text,caption 兜底(纯图/视频消息的说明文字同样参与判定)
	const rawText = (typeof message.text === 'string' && message.text !== '')
		? message.text
		: (typeof message.caption === 'string' ? message.caption : '');
	if (!rawText || rawText.trim() === '') return false;
	let hit = false;
	try {
		hit = regex.test(rawText);
	} catch (error) {
		console.error(`[入群关键词] 正则匹配异常(已忽略): chatId=${chatId}, tgid=${userId}, error=${error && error.message}`);
		return false;
	}
	if (!hit) return false;
	// d) 管理员豁免(查询失败按"非管理员"处理,但随后仍受 e/f 守卫约束)
	try {
		if (await checkIfUserIsAdminInMainGroup(userId, chatId)) {
			console.log(`[入群关键词] 跳过:发送者为本群管理员 tgid=${userId}, chatId=${chatId}, speakCount=${speakCount}`);
			return false;
		}
	} catch (error) {
		console.error(`[入群关键词] 管理员判定失败(按非管理员继续): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	// e) 本群状态守卫:白名单/禁言/封禁 → 已处罚或已豁免,不重复处理;无记录(null)视为可处理
	let recordedStatus = null;
	try {
		recordedStatus = await dbGetUserGroupStatus(env, userId, chatId);
	} catch (error) {
		console.error(`[入群关键词] 读取本群状态失败(按无记录继续): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	if (recordedStatus === GROUP_MEMBER_STATUS.WHITELISTED
		|| recordedStatus === GROUP_MEMBER_STATUS.MUTED
		|| recordedStatus === GROUP_MEMBER_STATUS.BANNED) {
		console.log(`[入群关键词] 跳过:本群状态为「${recordedStatus}」,不重复处罚 tgid=${userId}, chatId=${chatId}`);
		return false;
	}
	// f) 入群时间守卫:仅"最近入群且在窗口内"的用户参与判定;未知(0)或超窗口 → 不触发
	let joinedAt = 0;
	try {
		joinedAt = await dbGetUserGroupJoinedAt(env, userId, chatId);
	} catch (error) {
		console.error(`[入群关键词] 读取入群时间失败(按未知处理): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	const nowSec = Math.floor(Date.now() / 1000);
	if (!(joinedAt > 0) || (nowSec - joinedAt) > JOIN_BAN_KEYWORD_MAX_JOIN_AGE_SECONDS) {
		return false;
	}

	// ---- 处罚:1) 群内禁言 ----
	try {
		await muteChatMember(chatId, userId);
	} catch (error) {
		// 禁言预检发现目标已被封禁:不降级封禁状态,如实记录"封禁"并简短提示
		if (error && error.code === 'TARGET_ALREADY_BANNED') {
			try {
				await dbSetUserGroupStatus(env, userId, chatId, GROUP_MEMBER_STATUS.BANNED);
				await sendTelegramMessage(chatId, 'ℹ️ 该用户已被封禁，无需禁言', undefined, message.message_id);
			} catch (innerError) {
				console.error(`[入群关键词] 封禁状态写入/提示失败: tgid=${userId}, chatId=${chatId}, error=${innerError && innerError.message}`);
			}
			console.log(`[入群关键词] 目标已被封禁(未降级禁言): tgid=${userId}, chatId=${chatId}, speakCount=${speakCount}`);
			return true;
		}
		// 用户不在群内(已退群/被踢):不写状态、静默
		if (String(error && error.message).includes('PARTICIPANT_ID_INVALID')) {
			console.log(`[入群关键词] 目标不在群内，静默跳过: tgid=${userId}, chatId=${chatId}, speakCount=${speakCount}`);
			return true;
		}
		// 其它真正未预期的禁言失败:记 error 日志 + 简短提示(不做状态写入,避免与实际不一致);
		// 返回 false 让主流程继续(处罚未生效,后续"联网黑名单自动查杀"等既有机制仍可兜底处置)。
		console.error(`[入群关键词] 禁言失败: tgid=${userId}, chatId=${chatId}, speakCount=${speakCount}, error=${error && error.message}`);
		try {
			await sendTelegramMessage(chatId, '⚠️ 检测到疑似广告账号，但自动禁言失败，请管理员手动处理', undefined, message.message_id);
		} catch (innerError) {
			console.error(`[入群关键词] 失败提示发送失败: chatId=${chatId}, error=${innerError && innerError.message}`);
		}
		return false;
	}

	// ---- 处罚:2) 写本群状态"禁言" + 3) 回复被处罚的那条消息 ----
	try {
		await dbSetUserGroupStatus(env, userId, chatId, GROUP_MEMBER_STATUS.MUTED);
		await sendTelegramMessage(chatId, buildJoinBanNoticeBody(from, userId, { joinedAt, speakCount, nowSec }), buildJoinBanNoticeKeyboard(chatId, userId), message.message_id);
		console.log(`[入群关键词] 命中并已禁言: tgid=${userId}, chatId=${chatId}, speakCount=${speakCount}, joinedAt=${joinedAt}, 状态=MUTED`);
	} catch (error) {
		console.error(`[入群关键词] 禁言后处理失败(禁言已生效): tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
	}
	return true;
}

// 入群关键词处罚通知的管理员操作回调(jkb: 前缀):
//   jkb:ok:<chatId>:<userId>   误封解封 → 解除本群封禁 + 恢复发言 + 状态写回"健康"
//   jkb:ban:<chatId>:<userId>  永久封禁 → 删除违规消息 + 踢出本群 + 写入联网黑名单
// 权限:仅"当前主群"的管理员可操作(checkIfUserIsAdminInChat 实时校验,空名单 fail-closed)。
// 结果:编辑原通知消息,追加操作人与执行结果,并移除按钮(inline_keyboard 置空),防止重复点击。
// 返回 true 表示已消费该回调(成功/失败/越权均算),调用方不再交给后续回调处理器。
async function handleJoinKeywordCallbackQuery(callbackQuery, env) {
	const data = callbackQuery?.data || '';
	if (!data.startsWith(JOIN_BAN_BUTTON_PREFIX)) return false;

	// callback_data 固定 4 段:jkb:<action>:<chatId>:<userId>(chatId 为负数,userId 为纯数字)
	const parts = data.split(':');
	const action = parts[1];
	const chatIdRaw = parts[2];
	const userIdRaw = parts[3];
	const chatId = Number(chatIdRaw);
	const userId = String(userIdRaw || '');

	const message = callbackQuery?.message;
	const noticeChatId = message?.chat?.id;

	// 仅主群内生效:通知必然发在主群,且 chatId 必须与通知所在群一致(防跨群构造 callback_data)
	if (!Number.isFinite(chatId) || !/^\d+$/.test(userId)
		|| noticeChatId === undefined || noticeChatId === null
		|| String(noticeChatId) !== String(chatId)
		|| !isMainGroup(chatId)) {
		try { await answerCallbackQuery(callbackQuery.id, '无效操作', true); } catch (_) { }
		return true;
	}
	if (action !== 'ok' && action !== 'ban') {
		try { await answerCallbackQuery(callbackQuery.id, '无效操作', true); } catch (_) { }
		return true;
	}

	// 权限:仅当前主群管理员(实时查 getChatAdministrators,空名单 fail-closed)
	const operatorId = callbackQuery?.from?.id;
	let isAdmin = false;
	try {
		isAdmin = await checkIfUserIsAdminInChat(operatorId, chatId);
	} catch (error) {
		console.error(`[入群关键词回调] 管理员判定失败(按非管理员处理): tgid=${operatorId}, chatId=${chatId}, error=${error && error.message}`);
	}
	if (!isAdmin) {
		try { await answerCallbackQuery(callbackQuery.id, '仅限本群管理员操作', true); } catch (_) { }
		return true;
	}

	const messageId = message.message_id;
	const removeButtons = { inline_keyboard: [] };
	const operatorMention = formatUserMention(callbackQuery.from)
		|| `<a href="tg://user?id=${escapeHtml(operatorId)}">${escapeHtml(operatorId)}</a>`;
	// 通知消息以 reply 形式挂在违规消息上 → 从 reply_to_message 还原要删除的违规消息 ID
	const violationMessageId = message?.reply_to_message?.message_id;
	// 被处理人对象(供编辑后的正文自证"处理的是谁"):优先 reply 快照,缺失时才 getChat 反查。
	// 每个回调仅解析一次,ok/ban 两个分支共用,分支内部不再重复请求。
	const targetUser = await resolveJoinBanCallbackTarget(message, userId);
	// 2026-12 新增:就地编辑后的通知同样保留「入群时间 + 触发消息」两行明细(便于管理员事后追溯判断是否误封)。
	// 位置在 targetUser 解析之后(不打乱既有解析顺序),ok/ban 两分支共用这一次读取;
	// noticeDetail 读不到(0/null)时由 buildJoinBanDetailLines 自行省略对应行,绝不阻断处置流程。
	// 相对时长基准传 message.date(通知消息自身发送时刻)→ 编辑态与发送态括号内相对时长逐字一致;
	// message.date 缺失/非法时 loadJoinBanNoticeDetail 内部回退当前时刻(不出现 NaN)。
	const noticeDetail = await loadJoinBanNoticeDetail(env, userId, chatId, message?.date);

	if (action === 'ok') {
		// 误封解封:解除本群封禁(幂等)+ 恢复全部发言权限 + 状态写回"健康"(不改联网黑名单)
		console.log(`[入群关键词回调] 误封解封开始: tgid=${userId}, chatId=${chatId}, operator=${operatorId}`);
		try {
			await unbanUserInChat(chatId, userId);
			await restrictUserInChat(chatId, userId);
			await dbSetUserGroupStatus(env, userId, chatId, GROUP_MEMBER_STATUS.HEALTHY);
			// 编辑后的正文 = 原文案常量 + 被处理人行 + (若有明细)两行明细 + 本次处置结果
			const editLines = [
				JOIN_BAN_KEYWORD_NOTICE,
				'',
				buildJoinBanTargetLine(targetUser, userId, false),
				...buildJoinBanDetailLines(noticeDetail.joinedAt, noticeDetail.speakCount, noticeDetail.nowSec),
				'✅ <b>已执行 误封解封</b>',
				`👮 操作人: ${operatorMention}`,
				'📌 本群状态: 已恢复发言'
			];
			const editResult = await editMessageText(chatId, messageId, editLines.join('\n'), removeButtons);
			// 仅当通知确实已就地编辑出处理结果(editResult.ok 为真)才安排删除;
			// 编辑失败(null / ok:false)则保留通知,便于管理员查看处理前状态。
			if (editResult?.ok) {
				// 登记定时删除(与 /ban、/spam 通知同一套清扫链路,3~6 分钟内清除)
				await scheduleExistingMessageAutoDelete(env, chatId, messageId);
			}
			console.log(`[入群关键词回调] 误封解封成功: tgid=${userId}, chatId=${chatId}, operator=${operatorId}`);
			try { await answerCallbackQuery(callbackQuery.id, '已解除禁言'); } catch (_) { }
		} catch (error) {
			console.error(`[入群关键词回调] 误封解封失败: tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
			try { await answerCallbackQuery(callbackQuery.id, `解封失败: ${String(error.message).slice(0, 80)}`, true); } catch (_) { }
		}
		return true;
	}

	// 永久封禁:删除违规消息 → 踢出本群 → 状态"封禁" → 写入联网黑名单
	console.log(`[入群关键词回调] 永久封禁开始: tgid=${userId}, chatId=${chatId}, operator=${operatorId}`);
	try {
		let violationDeleted = false;
		if (violationMessageId) {
			violationDeleted = await deleteMessage(chatId, violationMessageId);
		}
		await banUserPermanently(chatId, userId);
		await dbSetUserGroupStatus(env, userId, chatId, GROUP_MEMBER_STATUS.BANNED);
		const result = await addToBlacklist(userId, env, 'ban', operatorId);
		const blacklistLine = (result.success || result.alreadyExists)
			? '已加入'
			: `写入失败(${escapeHtml(String(result.message || '未知原因'))})`;
		// 编辑后的正文 = 原文案常量 + 被处理人行(脱敏) + (若有明细)两行明细 + 本次处置结果
		const editLines = [
			JOIN_BAN_KEYWORD_NOTICE,
			'',
			buildJoinBanTargetLine(targetUser, userId, true),
			...buildJoinBanDetailLines(noticeDetail.joinedAt, noticeDetail.speakCount, noticeDetail.nowSec),
			'🔨 <b>已执行 永久封禁</b>',
			`👮 操作人: ${operatorMention}`,
			`📌 联网黑名单: ${blacklistLine}`,
			`🗑 违规消息: ${violationDeleted ? '已删除' : '未删除(可能已被删除或缺少消息ID)'}`
		];
		const editResult = await editMessageText(chatId, messageId, editLines.join('\n'), removeButtons);
		// 仅当通知确实已就地编辑出处理结果(editResult.ok 为真)才安排删除;
		// 编辑失败(null / ok:false)则保留通知,便于管理员查看处理前状态。
		if (editResult?.ok) {
			// 登记定时删除(与 /ban、/spam 通知同一套清扫链路,3~6 分钟内清除)
			await scheduleExistingMessageAutoDelete(env, chatId, messageId);
		}
		console.log(`[入群关键词回调] 永久封禁成功: tgid=${userId}, chatId=${chatId}, operator=${operatorId}, 黑名单=${result.success ? 'new' : (result.alreadyExists ? 'exists' : 'failed')}`);
		try { await answerCallbackQuery(callbackQuery.id, '已永久封禁并加入联网黑名单'); } catch (_) { }
	} catch (error) {
		console.error(`[入群关键词回调] 永久封禁失败: tgid=${userId}, chatId=${chatId}, error=${error && error.message}`);
		try { await answerCallbackQuery(callbackQuery.id, `封禁失败: ${String(error.message).slice(0, 80)}`, true); } catch (_) { }
	}
	return true;
}

async function handleMessage(message, env, ctx, activityInfo) {
	if (await handleNewChatMemberBots(message, env)) {
		return;
	}

	if (!message.from) {
		logBotModeration('skip:no-message-from', getMessageLogInfo(message));
		return;
	}

	const chatId = message.chat.id;
	const userId = message.from.id;
	const text = message.text;
	const username = message.from.username || message.from.first_name || '用户';

	// 新人入群关键词拦截(仅主群,2026-10 新增):命中即在群内禁言 + 私聊自助解封提示。
	// 位置说明:
	//   - 在 handleNewChatMemberBots 提前 return 之后(入群服务消息的 from 是"拉人者",不参与本判定);
	//   - 在 !message.from 守卫之后(本逻辑需要发送者身份);
	//   - 在联网查杀之前(命中者直接按"广告账号"处置,无需再走查杀;且禁言后状态为"禁言",查杀也会跳过);
	//   - 命令消息(/check 等)不匹配关键词正则,不会被误判(且"发言次数"守卫只覆盖前 2 条)。
	// activityInfo 为 recordUserActivity 的返回值(第 4 参):缺省时 speakCount 按 0 处理 → 本功能不触发(向后兼容)。
	try {
		if (await handleJoinBanKeyword(message, env, activityInfo)) {
			return;
		}
	} catch (error) {
		console.error('[入群关键词] 处理异常(已忽略):', error && error.message);
	}

	// 联网黑名单自动查杀(消息路径):真人发送的每条消息(任意聊天,含任一主群与其他群/私聊)
	// 都过一遍查杀;是否真正触发由函数内部守卫决定(群聊类型 + 绑定 D1 + bot 是群管理员)。
	// - 命令消息也会走到这里:命令发送者通常为本群管理员(不在 联网黑名单)或已被 TG API
	//   拒绝禁言(管理员不可被 restrict),不会误杀;
	// - 私聊/频道在函数内部按 chat.type 直接跳过;任一主群现在同样纳入查杀,命中即禁言。
	try {
		await handleNetworkBlacklistKill(message.chat, [message.from], env, message.message_id);
	} catch (error) {
		console.error('[联网查杀] 消息路径异常:', error.message);
	}

	// 处理管理员 /spam:
	// - 任一主群:添加被回复用户到 联网黑名单(可同步修改 is_blacklisted),并在该群即时禁言 +
	//   状态"禁言"(与 /ban 行为一致,封堵"已拉黑却仍在主群自由发言"漏洞);
	// - 非主群(bot 为该群管理员):仅本群禁言 + 状态"禁言",不修改 is_blacklisted。
	if (isSpamCommand(text)) {
		const isGroupIdChat = isMainGroup(chatId);
		if (!isGroupIdChat) {
			// 非主群:模式触发条件 = bot 是该群管理员;仅维护本群状态,不同步 联网黑名单
			if (message.chat.type !== 'group' && message.chat.type !== 'supergroup') {
				return;
			}
			if (!isDbReady(env)) {
				return;
			}
			const botIsAdmin = await checkIfBotIsAdminInChat(chatId);
			if (!botIsAdmin) {
				return; // 模式未启用,保持原行为(不处理)
			}
			const isAdmin = await checkIfUserIsAdminInChat(userId, chatId);
			if (!isAdmin) {
				await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限本群管理员使用。');
				return;
			}
			const repliedUserId = message.reply_to_message?.from?.id;
			if (!repliedUserId) {
				await sendTelegramMessage(chatId, '❌ 请回复要禁言的用户消息后再发送 <code>/spam</code>');
				return;
			}
			try {
				await muteChatMember(chatId, repliedUserId);
				await dbSetUserGroupStatus(env, repliedUserId, chatId, GROUP_MEMBER_STATUS.MUTED);
				// 群内禁言通知:有 reply_to_message.from 用户对象,用 formatBannedUserLabel 展示
				// "脱敏用户名(TGID)" 避免广告用户名二次传播;无 reply(理论上不会走到这里,
				// 前置已校验)时回退到 ID 链接(TGID 本身无广告内容)。
				const muteUserLabel = message.reply_to_message?.from
					? formatBannedUserLabel(message.reply_to_message.from)
					: `<a href="tg://user?id=${repliedUserId}">${repliedUserId}</a>`;
				await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `✅ 已在群内禁言 ${muteUserLabel}\n📌 本地黑名单: 禁言`));
				// 回复 /spam 场景:被回复的这条消息即违规内容,处理成功后同步删除
				// (deleteMessage 内部已 try-catch,失败仅记日志,不阻塞主流程)。
				await deleteMessage(chatId, message.reply_to_message.message_id);
			} catch (error) {
				// 禁言预检发现目标已被封禁:不降级封禁状态,如实记录"封禁",提示后照旧删除被回复消息
				if (error && error.code === 'TARGET_ALREADY_BANNED') {
					await dbSetUserGroupStatus(env, repliedUserId, chatId, GROUP_MEMBER_STATUS.BANNED);
					await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, 'ℹ️ 该用户已被封禁，无需禁言'));
					// deleteMessage 内部已 try-catch,独立于禁言成败
					await deleteMessage(chatId, message.reply_to_message.message_id);
				} else {
					await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `⚠️ 禁言失败: ${escapeHtml(error.message)}`));
				}
			}
			return;
		}

		// /spam 主群路径:走到此处时消息必在主群群内(私聊会在上方 !isGroupIdChat 分支被 chat.type 守卫 return),
		// 多主群越权修复 → 仅限"本主群"管理员执行(规则 2),不允许其它主群管理员越权。
		const isAdmin = await checkIfUserIsAdminInMainGroup(userId, chatId);
		if (!isAdmin) {
			// 备用通道:非管理员但拥有 /ad 权限(当前所在主群助推者或 /ad 白名单)→ 按 /ad 举报投票逻辑处理
			const isBoosted = await checkIfUserBoostedInChat(chatId, userId);
			const isAllowed = await isAdAllowlisted(env, userId);
			if (!isBoosted && !isAllowed) {
				// 两者都不是→完全静默
				return;
			}
			// 非管理员但拥有 /ad 权限 → 按 /ad 举报投票逻辑处理
			const adLikeMessage = { ...message, text: message.text.replace(/^\s*\/(?:spam|ban)(?:@[^\s]+)?/i, '/ad') };
			await handleAdCommand(adLikeMessage, env);
			return;
		}

		const repliedUserId = message.reply_to_message?.from?.id;
		if (!repliedUserId) {
			await sendTelegramMessage(chatId, '❌ 请回复要加入联网黑名单的用户消息后再发送 <code>/spam</code>');
			return;
		}

		const result = await addToBlacklist(repliedUserId, env, 'spam', message.from.id);
		// 群内禁言/拉黑通知:reply 触发下 message.reply_to_message.from 可拿到被处理用户对象,
		// 用 formatBannedUserLabel 输出 "脱敏用户名(TGID)" —— 封禁场景要避免广告用户名二次传播;
		// addToBlacklist success 文案沿用同样格式;禁言子消息也复用同一变量避免风格不一致。
		const spamUserLabel = message.reply_to_message?.from
			? formatBannedUserLabel(message.reply_to_message.from)
			: `<a href="tg://user?id=${repliedUserId}">${repliedUserId}</a>`;

		if (result.success) {
			let responseMessage = `✅ 已将用户 ${spamUserLabel} 添加到联网黑名单`;
			// 主群(任一)内 /spam = 拉黑 + 群内即时禁言(与 /ban 一致):
			// 禁言成功后同步本群状态"禁言",避免"已拉黑(is_blacklisted=1)却仍在主群自由发言"的漏洞。
			if (isManagedGroupMessage(message)) {
				try {
					await muteChatMember(chatId, repliedUserId);
					await markUserGroupStatus(env, repliedUserId, GROUP_MEMBER_STATUS.MUTED, chatId);
					responseMessage += `\n✅ 已在群内禁言 ${spamUserLabel}`;
				} catch (error) {
					// 禁言预检发现目标已被封禁:不降级封禁状态,如实记录"封禁"并提示
					if (error && error.code === 'TARGET_ALREADY_BANNED') {
						await markUserGroupStatus(env, repliedUserId, GROUP_MEMBER_STATUS.BANNED, chatId);
						responseMessage += '\nℹ️ 该用户已被封禁，未执行禁言';
					} else if (String(error.message).includes('PARTICIPANT_ID_INVALID')) {
						responseMessage += '\nℹ️ 该用户当前不在群内，未执行禁言';
					} else {
						// 上方两个预期分支(TARGET_ALREADY_BANNED/PARTICIPANT_ID_INVALID)属正常业务分流,不打 error 日志
						// 仅此处真正未预期的禁言失败才记录 error,避免 CF 后台将预期分流误报为错误
						console.error('群内禁言失败:', error);
						responseMessage += `\n⚠️ 黑名单已处理，但群内禁言失败: ${escapeHtml(error.message)}`;
					}
				}
			}
			// 回复 /spam 场景:被回复的这条消息即违规内容,拉黑处理成功后同步删除
			// (deleteMessage 内部已 try-catch,失败仅记日志,不阻塞主流程)。
			if (message.reply_to_message) {
				await deleteMessage(chatId, message.reply_to_message.message_id);
			}
			await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, responseMessage));
		} else {
			// 2026-09-08 修复:addToBlacklist 返回 alreadyExists(该用户已在联网黑名单)时,
			// 被回复的这条消息即违规内容 → 同样先删除再提示(与 /ban 主群 alreadyExists 分支一致),
			// 避免 /spam 重复举报时被回复的广告消息残留群内;非 alreadyExists 的真实失败
			// (未绑定 KV/D1、写入异常等)保持原样只提示不删除(deleteMessage 内部已 try-catch)。
			if (result.alreadyExists && message.reply_to_message) {
				await deleteMessage(chatId, message.reply_to_message.message_id);
				await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `${result.message}\nTG ID: ${spamUserLabel}\n✅ 已删除被举报的违规消息`));
			} else {
				await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `${result.message}\nTG ID: ${spamUserLabel}`));
			}
		}
		return;
	}

	// 处理任一主群内 /ad - 发起隐藏的举报投票(动作只在该主群内生效,不跨群广播)
	if (isAdCommand(text)) {
		if (!isMainGroup(chatId)) {
			return;
		}
		// 删除 /ad 命令消息,隐藏命令痕迹(bot 非群管理员时删除失败仅打日志,不阻断后续流程)
		await deleteMessage(chatId, message.message_id);
		// /ad 主群路径:上方已 isMainGroup(chatId) 守卫,消息必在主群群内;
		// 多主群越权修复 → 仅限"本主群"管理员执行(规则 2),不允许其它主群管理员越权。
		const isAdmin = await checkIfUserIsAdminInMainGroup(userId, chatId);
		if (!isAdmin) {
			// 非管理员→检查助推者(当前主群) / 白名单
			const isBoosted = await checkIfUserBoostedInChat(chatId, userId);
			const isAllowed = await isAdAllowlisted(env, userId);
			if (!isBoosted && !isAllowed) {
				// 普通用户举报通道:回复消息 + /ad → 评级逻辑已收敛进 handleAdCommand(userReport 模式:
				// 先发占位消息,AI 评级 S/A/B 编辑为投票,拒答/unrecognized 按 🟡B 弹投票,
				// 明确 C/D/E 或 AI 基础设施失败(null)编辑为"未触发投票"收尾)。
				// 此处仅做"有无可评内容"门槛:非回复或无文字(caption 也算)→ 命令消息已删除,静默。
				const replyMsg = message.reply_to_message;
				const src = (typeof replyMsg?.text === 'string' && replyMsg.text.length > 0)
					? replyMsg.text
					: (typeof replyMsg?.caption === 'string' && replyMsg.caption.length > 0 ? replyMsg.caption : '');
				if (!src) {
					return; // 非回复方式或无文字内容 → 命令消息已删除,静默
				}
				await handleAdCommand(message, env, null, { userReport: true });
				return;
			}
		}
		await handleAdCommand(message, env);
		return;
	}

	// 管理员私聊: /add_ad_admin <tgid> — 添加热心群友白名单
	const addAdAdminCmd = parseCommand(text, 'add_ad_admin');
	if (addAdAdminCmd) {
		if (message.chat.type !== 'private') return;
		const isAdmin = await checkIfUserIsAdmin(userId);
		if (!isAdmin) return;
		const tgid = addAdAdminCmd.firstArg;
		if (!tgid || !/^\d+$/.test(tgid)) {
			await sendTelegramMessage(chatId, '❌ 使用方法: <code>/add_ad_admin &lt;用户ID&gt;</code>');
			return;
		}
		const list = await getAdAdminList(env);
		if (list.some((id) => String(id) === tgid)) {
			await sendTelegramMessage(chatId, `⚠️ TGID <code>${escapeHtml(tgid)}</code> 已在白名单中`);
			return;
		}
		list.push(tgid);
		await saveAdAdminList(env, list);
		await sendTelegramMessage(chatId, `✅ 已将 <code>${escapeHtml(tgid)}</code> 加入 /ad 发起白名单`);
		return;
	}

	// 管理员私聊: /del_ad_admin <tgid> — 移除热心群友白名单
	const delAdAdminCmd = parseCommand(text, 'del_ad_admin');
	if (delAdAdminCmd) {
		if (message.chat.type !== 'private') return;
		const isAdmin = await checkIfUserIsAdmin(userId);
		if (!isAdmin) return;
		const tgid = delAdAdminCmd.firstArg;
		if (!tgid || !/^\d+$/.test(tgid)) {
			await sendTelegramMessage(chatId, '❌ 使用方法: <code>/del_ad_admin &lt;用户ID&gt;</code>');
			return;
		}
		const list = await getAdAdminList(env);
		const idx = list.findIndex((id) => String(id) === tgid);
		if (idx === -1) {
			await sendTelegramMessage(chatId, `⚠️ TGID <code>${escapeHtml(tgid)}</code> 不在白名单中`);
			return;
		}
		list.splice(idx, 1);
		await saveAdAdminList(env, list);
		await sendTelegramMessage(chatId, `✅ 已将 <code>${escapeHtml(tgid)}</code> 从 /ad 发起白名单中移除`);
		return;
	}

	const checkCommand = parseCommand(text, 'check');
	// 处理管理员 /check - 支持回复用户或直接传入用户ID查询封禁状态
	if (checkCommand) {
		// 副群(非主群)判定(2026-10-15):/check 扩展至全部群;副群仅"该群管理员"可发起,
		// 且只返回查询结果、不返回解封按钮。
		const isGroupChatHere = message.chat?.type === 'group' || message.chat?.type === 'supergroup';
		const isSubGroupHere = isGroupChatHere && !isMainGroup(chatId);

		if (!isPrivateOrManagedGroup(message) && !isSubGroupHere) {
			return;
		}

		// 鉴权分流(2026-10-15):私聊 → 任一主群管理员;主群群内 → 仅该主群管理员;
		// 副群 → bot 须为该群管理员(模式总闸,与 /ban 非主群分支一致)+ 发起人须为该群管理员。
		// 保持 /check 既有"鉴权失败静默 return"行为(不输出权限提示)。
		let isAdmin;
		if (isSubGroupHere) {
			if (!(await checkIfBotIsAdminInChat(chatId))) {
				return;
			}
			isAdmin = await checkIfUserIsAdminInChat(userId, chatId);
		} else {
			isAdmin = await checkCommandAdmin(userId, message);
		}
		if (!isAdmin) {
			return;
		}

		const repliedUser = message.reply_to_message?.from;
		const tgidToCheck = getCommandTargetUserId(checkCommand, message);
		if (!tgidToCheck) {
			await sendTelegramMessage(chatId, '❌ 使用方法: <code>/check 用户ID</code>，或在群内回复用户消息发送 <code>/check</code>');
			return;
		}

		if (!/^\d+$/.test(tgidToCheck)) {
			await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
			return;
		}

		// 占位 + 编辑落定(用户反馈:之前占位与查询结果两条消息挤在一起不美观):
		// 改为先发占位,捕获 messageId,最终结果用 editMessageText 替换占位,
		// 对话上下文里只剩一条消息,管理员体验更清晰。
		const placeholderSent = await sendTelegramMessage(chatId, `🔍 正在查询 TGID: <code>${escapeHtml(tgidToCheck)}</code> 的封禁状态...`);
		const placeholderMessageId = placeholderSent?.ok ? placeholderSent.result?.message_id : null;
		if (!placeholderMessageId) {
			console.error('[/check] 占位消息发送失败(继续流程):', JSON.stringify(placeholderSent));
		}

		let targetUser = null;
		if (!checkCommand.firstArg && repliedUser?.id?.toString() === tgidToCheck) {
			targetUser = repliedUser;
		} else {
			targetUser = await getManagedGroupUser(tgidToCheck);
		}

		const response = await buildBanlistCheckResponse(tgidToCheck, {
			targetUser,
			// 副群只返回查询结果、不返回解封按钮(2026-10-15 用户定版);主群/私聊保持 true
			includeReviewAction: !isSubGroupHere,
			actionInCurrentChat: isManagedGroupMessage(message),
			// 群内场景(主群或副群)顺带展示"该用户在当前群组的实时状态";私聊场景传 null(无"当前群"语义,多主群会歧义)
			chatInfo: (isManagedGroupMessage(message) || isSubGroupHere) ? message.chat : null,
			// 副群隐藏 GKY 明细树,只输出布尔结论行;主群/私聊缺省 falsy → 旧行为逐字不变(2026-10-15 用户定版)
			hideGkyDetails: isSubGroupHere,
			env
		});
		// 编辑占位为最终结果(失败兜底:fallback 另发一条)
		let finalMessageId = placeholderMessageId;
		if (placeholderMessageId) {
			await editMessageText(chatId, placeholderMessageId, response.text, response.replyMarkup);
		} else {
			const fallbackSent = await sendTelegramMessage(chatId, response.text, response.replyMarkup);
			finalMessageId = fallbackSent?.ok ? fallbackSent.result?.message_id : null;
		}
		// 后台补录:注册 waitUntil,完成后二次编辑把占位行替换为入群时间行(偶发任务,不再为 CPU 预算妥协)
		if (response.mtpPending && finalMessageId && ctx && typeof ctx.waitUntil === 'function') {
			ctx.waitUntil(mtpRunJoinedAtBackfillTask(env, {
				editChatId: chatId,
				editMessageId: finalMessageId,
				queryChatId: response.mtpPending.currentChatId,
				tgid: response.mtpPending.tgid,
				baseText: response.text,
				replyMarkup: response.replyMarkup
			}));
		}
		return;
	}

	// 处理 /start 命令（包含 deep link 参数）
	if (text && text.startsWith('/start')) {
		// 检查是否有参数 (例如: /start check_8435016129)
		const parts = text.split(' ');
		if (parts.length > 1 && parts[1].startsWith('check_')) {
			// 多主群越权修复:按消息场景分流管理员鉴权(规则 1/2/3):
			//   - 私聊 → 任一主群(A 或 B)管理员(规则 1);
			//   - 主群群内 → 仅该主群自身管理员(规则 2/3);
			//   - 其它群 → 该 deep-link 查询入口仅限私聊/主群使用,静默忽略。
			const isPrivateChatHere = message.chat?.type === 'private';
			const isMainGroupChatHere = isMainGroup(chatId);
			if (!isPrivateChatHere && !isMainGroupChatHere) {
				return; // 其它群:静默忽略
			}

			let isAdmin;
			if (isPrivateChatHere) {
				// 私聊:任一主群管理员均可发起查询
				isAdmin = await checkIfUserIsAdminInAnyMainGroup(userId);
			} else {
				// 主群群内:仅该主群管理员可发起查询
				isAdmin = await checkIfUserIsAdminInMainGroup(userId, chatId);
			}

			if (!isAdmin) {
				if (isPrivateChatHere) {
					// 多主群权限提示(2026-09-04 用户反馈):私聊权限判定为"任一主群管理员",
					// 提示文案须列出全部主群(旧版 getGroupInfo() 无参只取 GROUP_ID_SET[0],多主群时误导);
					// 群名统一走 formatMainGroupsNamesHint 链接渲染(公开群 <a href="https://t.me/xxx">群名</a>,
					// 私有群/fallback 回退 群名<code>(chatId)</code>),复用 getChatInfoCached 永久缓存(0 额外请求)。
					const mainGroupInfos = await listMainGroupInfos(env);
					const groupsLabel = formatMainGroupsNamesHint(mainGroupInfos);
					await sendTelegramMessage(chatId, `❌ <b>权限不足</b>\n\n此功能仅限 ${groupsLabel} 的管理员使用。`);
				} else {
					// 主群群内:仅限本群管理员
					await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限本群管理员使用。');
				}
				return;
			}

			// 提取 TGID
			const tgidToCheck = parts[1].replace('check_', '');
			// 占位 + 编辑落定(同 /check 命令):先发占位,再编辑为最终结果,避免两条独立消息挤一起
			const placeholderSent = await sendTelegramMessage(chatId, `🔍 正在查询 TGID: <code>${escapeHtml(tgidToCheck)}</code> 的封禁状态...`);
			const placeholderMessageId = placeholderSent?.ok ? placeholderSent.result?.message_id : null;
			if (!placeholderMessageId) {
				console.error('[/check deep-link] 占位消息发送失败(继续流程):', JSON.stringify(placeholderSent));
			}
			// 主群群内 deep-link 同样顺带展示"该用户在当前群组的实时状态";私聊场景传 null(无"当前群"语义)
			const response = await buildBanlistCheckResponse(tgidToCheck, {
				includeReviewAction: true,
				chatInfo: isMainGroupChatHere ? message.chat : null,
				env
			});
			let finalMessageId = placeholderMessageId;
			if (placeholderMessageId) {
				await editMessageText(chatId, placeholderMessageId, response.text, response.replyMarkup);
			} else {
				const fallbackSent = await sendTelegramMessage(chatId, response.text, response.replyMarkup);
				finalMessageId = fallbackSent?.ok ? fallbackSent.result?.message_id : null;
			}
			// 后台补录:注册 waitUntil,完成后二次编辑把占位行替换为入群时间行(偶发任务,不再为 CPU 预算妥协)
			if (response.mtpPending && finalMessageId && ctx && typeof ctx.waitUntil === 'function') {
				ctx.waitUntil(mtpRunJoinedAtBackfillTask(env, {
					editChatId: chatId,
					editMessageId: finalMessageId,
					queryChatId: response.mtpPending.currentChatId,
					tgid: response.mtpPending.tgid,
					baseText: response.text,
					replyMarkup: response.replyMarkup
				}));
			}

			return;
		}

		// 普通的 /start 命令，显示欢迎消息
	}

	const banCommand = parseCommand(text, 'ban');
	// 处理 /ban 命令:
	// - 主群(任一)/私聊:添加用户到 联网黑名单(可同步修改 is_blacklisted);
	// - 非主群(bot 为该群管理员):仅本群封禁踢出 + 状态"封禁",不修改 is_blacklisted。
	if (banCommand) {
		const isGroupIdChat = isMainGroup(chatId);
		const isGroupChat = message.chat.type === 'group' || message.chat.type === 'supergroup';

		// 非主群:模式触发条件 = bot 是该群管理员;仅维护本群状态,不同步 联网黑名单
		if (isGroupChat && !isGroupIdChat) {
			if (!isDbReady(env)) {
				return;
			}
			const botIsAdmin = await checkIfBotIsAdminInChat(chatId);
			if (!botIsAdmin) {
				return; // 模式未启用,保持原行为(不处理)
			}
			const isAdmin = await checkIfUserIsAdminInChat(userId, chatId);
			if (!isAdmin) {
				await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限本群管理员使用。');
				return;
			}
			const targetUserId = getCommandTargetUserId(banCommand, message);
			if (!targetUserId) {
				await sendTelegramMessage(chatId, '❌ 使用方法: <code>/ban 用户ID</code>，或在群内回复用户消息发送 <code>/ban</code>');
				return;
			}
			if (!/^\d+$/.test(targetUserId)) {
				await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
				return;
			}
			try {
				await banUserPermanently(chatId, targetUserId);
				await dbSetUserGroupStatus(env, targetUserId, chatId, GROUP_MEMBER_STATUS.BANNED);
				await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `✅ 已封禁 <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 并移出本群\n📌 本地黑名单: 封禁`));
				// 回复 /ban 场景:被回复的这条消息即违规内容,封禁成功后同步删除
				// (deleteMessage 内部已 try-catch,失败仅记日志,不阻塞主流程)。
				if (message.reply_to_message) {
					await deleteMessage(chatId, message.reply_to_message.message_id);
				}
			} catch (error) {
				await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, `⚠️ 封禁失败: ${escapeHtml(error.message)}`));
			}
			return;
		}

		// 仅允许私聊或主群(任一)内使用
		if (!isPrivateOrManagedGroup(message)) {
			return;
		}

		// /ban 主群路径:主群群内与私聊都可达 → 按场景分流(规则 1/2):
		//   私聊 → 任一主群管理员;主群群内 → 仅该主群管理员;其它群已被上方 isPrivateOrManagedGroup 拦截。
		const isAdmin = await checkCommandAdmin(userId, message);
		if (!isAdmin) {
			// 备用通道:非管理员但拥有 /ad 权限(当前所在主群助推者或 /ad 白名单)→ 按 /ad 举报投票逻辑处理
			const isBoosted = await checkIfUserBoostedInChat(chatId, userId);
			const isAllowed = await isAdAllowlisted(env, userId);
			if (isBoosted || isAllowed) {
				// 按 /ad 举报投票逻辑处理;若为私聊,handleAdCommand 内部会静默 return(符合预期)
				const adLikeMessage = { ...message, text: message.text.replace(/^\s*\/(?:spam|ban)(?:@[^\s]+)?/i, '/ad') };
				await handleAdCommand(adLikeMessage, env);
				return;
			}
			// 两者都不是→保持原提示
			await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限群组管理员使用。');
			return;
		}

		// 提取要封禁的用户ID
		const targetUserId = getCommandTargetUserId(banCommand, message);
		if (!targetUserId) {
			await sendTelegramMessage(chatId, '❌ 使用方法: <code>/ban 用户ID</code>，或在群内回复用户消息发送 <code>/ban</code>');
			return;
		}

		if (!/^\d+$/.test(targetUserId)) {
			await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
			return;
		}

		// 添加到黑名单
		const result = await addToBlacklist(targetUserId, env, 'ban', message.from.id);
		let responseMessage = result.message;

		if (isManagedGroupMessage(message) && (result.success || result.alreadyExists)) {
			try {
				await muteChatMember(chatId, targetUserId);
				// 群内禁言通知:reply 触发下 message.reply_to_message.from 可拿到用户对象,
				// 用 formatBannedUserLabel 展示 "脱敏用户名(TGID)" 避免广告用户名二次传播;
				// 参数化 /ban 12345 触发时无 reply,fallback 到纯 TGID 链接(TGID 无广告内容)。
				const banUserLabel = message.reply_to_message?.from
					? formatBannedUserLabel(message.reply_to_message.from)
					: `<a href="tg://user?id=${targetUserId}">${targetUserId}</a>`;
				responseMessage += `\n✅ 已在群内禁言用户 ${banUserLabel}`;
				// 群内禁言成功 → 标记该用户在本群(当前主群)状态为"禁言"
				await markUserGroupStatus(env, targetUserId, GROUP_MEMBER_STATUS.MUTED, chatId);
			} catch (error) {
				// 禁言预检发现目标已被封禁:不降级封禁状态,如实记录"封禁"并提示
				if (error && error.code === 'TARGET_ALREADY_BANNED') {
					await markUserGroupStatus(env, targetUserId, GROUP_MEMBER_STATUS.BANNED, chatId);
					responseMessage += '\nℹ️ 该用户已被封禁，未执行禁言';
				} else if (String(error.message).includes('PARTICIPANT_ID_INVALID')) {
					responseMessage = result.success
						? '✅ 已将用户加入联网黑名单\nℹ️ 该用户当前不在群内，未执行禁言'
						: `${responseMessage}\nℹ️ 该用户当前不在群内，未执行禁言`;
				} else {
					// 上方两个预期分支(TARGET_ALREADY_BANNED/PARTICIPANT_ID_INVALID)属正常业务分流,不打 error 日志
					// 仅此处真正未预期的禁言失败才记录 error,避免 CF 后台将预期分流误报为错误
					console.error('群内禁言失败:', error);
					responseMessage += `\n⚠️ 黑名单已处理，但群内禁言失败: ${escapeHtml(error.message)}`;
				}
			}
			// 回复 /ban 场景:被回复的这条消息即违规内容,黑名单处理成功后同步删除
			// (独立于群内禁言是否成功;deleteMessage 内部已 try-catch,失败仅记日志)。
			if (message.reply_to_message) {
				await deleteMessage(chatId, message.reply_to_message.message_id);
			}
		}

		await scheduleNoticeAutoDelete(env, chatId, await sendTelegramMessage(chatId, responseMessage));
		return;
	}

	const unbanCommand = parseCommand(text, 'unban');
	// 处理 /unban 命令:
	// - 主群(任一)/私聊:从 联网黑名单移除(可同步修改 is_blacklisted);
	// - 非主群(bot 为该群管理员):本群白名单 + 解除封禁/禁言,不修改 is_blacklisted。
	if (unbanCommand) {
		const targetUserId = getCommandTargetUserId(unbanCommand, message);
		const isGroupIdChat = isMainGroup(chatId);
		const isGroupChat = message.chat.type === 'group' || message.chat.type === 'supergroup';

		// 非主群:白名单模式(仅维护本群状态,不同步 联网黑名单)
		if (isGroupChat && !isGroupIdChat) {
			if (!isDbReady(env)) {
				return;
			}
			const botIsAdmin = await checkIfBotIsAdminInChat(chatId);
			if (!botIsAdmin) {
				return; // 模式未启用,保持原行为(不处理)
			}
			if (!targetUserId) {
				await sendTelegramMessage(chatId, '❌ 使用方法: <code>/unban 用户ID</code>，或回复用户消息发送 <code>/unban</code>');
				return;
			}
			const isAdmin = await checkIfUserIsAdminInChat(userId, chatId);
			if (!isAdmin) {
				await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限本群管理员使用。');
				return;
			}
			if (!/^\d+$/.test(targetUserId)) {
				await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
				return;
			}
			try {
				await unbanUserInChat(chatId, targetUserId);
				try {
					await restrictUserInChat(chatId, targetUserId);
				} catch (restoreError) {
					// 用户不在群内(如已被踢出且未重新加入)→ restrictChatMember 报错,忽略:
					// 白名单状态已记录,待其重新入群时不会触发查杀
					console.log('[联网查杀] 恢复发言权限跳过(用户不在群内):', restoreError.message);
				}
				await dbSetUserGroupStatus(env, targetUserId, chatId, GROUP_MEMBER_STATUS.WHITELISTED);
				await sendTelegramMessage(chatId, `✅ 已将 <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 加入本群白名单，并解除封禁/禁言\n📌 本群状态: 白名单`);
			} catch (error) {
				await sendTelegramMessage(chatId, `⚠️ 操作失败: ${escapeHtml(error.message)}`);
			}
			return;
		}

		const shouldHandleAdminUnban = Boolean(targetUserId) || isGroupIdChat;

		// 有参数或群内回复用户时，处理黑名单移除。
		if (shouldHandleAdminUnban) {
			// 仅允许私聊或主群(任一)内使用
			if (!isPrivateOrManagedGroup(message)) {
				return;
			}

			// /unban(shouldHandleAdminUnban 分支):主群群内与私聊都可达 → 按场景分流(规则 1/2):
			//   私聊 → 任一主群管理员;主群群内 → 仅该主群管理员;其它群已被上方 isPrivateOrManagedGroup 拦截。
			const isAdmin = await checkCommandAdmin(userId, message);
			if (!isAdmin) {
				await sendTelegramMessage(chatId, '❌ <b>权限不足</b>\n\n此功能仅限群组管理员使用。');
				return;
			}

			if (!targetUserId) {
				await sendTelegramMessage(chatId, '❌ 使用方法: <code>/unban 用户ID</code>，或在群内回复用户消息发送 <code>/unban</code>');
				return;
			}

			if (!/^\d+$/.test(targetUserId)) {
				await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
				return;
			}

			// 从黑名单移除
			const result = await removeFromBlacklist(targetUserId, env, message.from.id);
			let responseMessage = result.message;

			if (result.success || result.notFound) {
				const restoreResult = await restoreUserInAllMainGroups(targetUserId, env);
				responseMessage += `\n${restoreResult.message}`;
			}

			await sendTelegramMessage(chatId, responseMessage);
			return;
		}
	}

	// 处理 /start 和 /unban 命令 - 显示欢迎消息
	// 2026-09-05 用户反馈：群内发 /start 也会进入本分支，欢迎词把完整自助解封口令广播到群里，
	// 等于扩散口令。欢迎词仅限私聊展示，群内命中一律静默忽略(仅记日志)。
	// 注意：群内带参数/回复的 /unban 在上方 unbanCommand 分支(shouldHandleAdminUnban)处理并 return，
	// 此处加私聊守卫不影响管理员解封路径。
	if (text === '/start' || text === '/unban') {
		if (message.chat.type !== 'private') {
			console.log(`[自助解封] 忽略群聊(${message.chat.type}) ${chatId} 中的欢迎词命令: ${text}`);
			return;
		}
		// 检查黑名单
		const blacklistCheck = await checkBlacklist(userId, env);
		if (blacklistCheck.isBlacklisted) {
			await sendTelegramMessage(chatId, blacklistCheck.message);
			return;
		}

		const mainGroupInfos = await listMainGroupInfos(env);
		const groupsLabel = formatMainGroupsNamesHint(mainGroupInfos);
		// 自助解封欢迎词展示"用户名(TGID)",而非裸 TGID:bot 在私聊场景中能看到 message.from 的
		// first_name/last_name/username,直接拼到文案里既友好又便于用户核对身份(用户反馈:只看到 TGID 不美观)。
		const userLabel = formatUserLabel(message.from);
		const welcomeMessage = `🤖 <b>亲爱的 ${userLabel}</b>，我是 <b>${groupsLabel}</b> 的 自助解封机器人

🔍 <b>请自行检查以下内容：</b>

1️⃣ 用户名是否包含广告内容？
2️⃣ 个人签名是否包含广告内容或链接？
3️⃣ 是否讨论了政治、NSFW、引战、嘲讽等内容？

✅ <b>如果你确定没有违反以上内容，请输入以下内容：</b>
	<code>我不是广告狗，我是误封的，希望可以解封。</code>`;

		await sendTelegramMessage(chatId, welcomeMessage);
	}
	// 检查用户回复是否包含必要内容
	// 2026-09-05 用户反馈：群内发送口令也会命中本分支，直接在群里执行完整自助解封
	// (回复"已同意解封"→ 恢复发言权限 → 向各主群广播 → GKY 二次审核上报)。
	// 自助解封仅限私聊使用：把 chat.type === 'private' 并入口令匹配条件，群内口令直接跳过
	// 整个分支并静默忽略(不回复，避免广告狗刷屏诱导 bot 刷屏)。守卫必须位于
	// tryAcquireSelfUnbanSlot 之前生效，保证群内口令不消耗 10 分钟冷却名额。
	else if (message.chat.type === 'private' && text && text.includes('我不是广告狗') && text.includes('我是误封的') && text.includes('希望可以解封')) {
		console.log(`[自助解封] 私聊 ${chatId} 命中解封口令, userId: ${userId}`);
		// 自助解封防刷冷却闸(10 分钟):狂发口令会反复触发解封流程并向主群广播解封通知。
		// 撞闸(10 分钟内已触发过)→ 只回复"近期已使用过 + 可重试时间",不执行解封、不向主群广播;
		// 放行 → 冷却时间戳已原子刷新,本次解封流程继续;DB/KV 故障 fail-open 放行,不阻断正常解封。
		const unbanSlot = await tryAcquireSelfUnbanSlot(env, userId);
		if (!unbanSlot.allowed) {
			const lastTriggerAt = unbanSlot.lastAt > 0 ? unbanSlot.lastAt : Math.floor(Date.now() / 1000);
			await sendTelegramMessage(chatId, buildSelfUnbanCooldownMessage(lastTriggerAt + SELF_UNBAN_COOLDOWN_SECONDS));
			return;
		}
		// KV 异常时保持放行策略：checkBlacklist 内部出错会返回 isBlacklisted=false
		const blacklistCheck = await checkBlacklist(userId, env);
		if (blacklistCheck.isBlacklisted) {
			await sendTelegramMessage(chatId, blacklistCheck.message);
			return;
		}

		// 发送确认消息:列出全部主群入口,方便用户点击返回(旧单群版仅列固定 GROUP_ID)。
		// 群名渲染统一走 formatMainGroupsNamesHint(2026-09-04 定版:群名一律带链接,
		// 与上方 /start 欢迎词同款;公开群 <a href="https://t.me/xxx">群名</a>,私有群/fallback 回退 群名<code>(chatId)</code>),
		// 替代旧版裸 @username 列表(formatMainGroupsHint)。
		const mainGroupInfos = await listMainGroupInfos(env);
		const mainGroupsHint = formatMainGroupsNamesHint(mainGroupInfos);
		await sendTelegramMessage(chatId, `✅ 已同意给予解封\n\n请点击 ${mainGroupsHint} 返回群组\n\n⚠️ 请注意：解封后请遵守群规，避免再次被封禁。`);

		// 恢复用户在全部主群的群内状态(逐主群 getChatMember → unban/restrict → 回写"健康"):
		// 旧单群版按单一 GROUP_ID 的 kicked/restricted/left/member 分支处理;
		// 多主群版遍历 GROUP_ID_SET,各群动作与失败明细由 restoreUserInAllMainGroups 聚合。
		try {
			const restoreResult = await restoreUserInAllMainGroups(userId, env);
			await sendTelegramMessage(chatId, restoreResult.message);
			// 系统后台通知 → 按群定向发送:各主群只收本群相关的动作/失败明细(broadcastPerGroup),
			// "用户不在群内"等信息性条目与隔壁主群的操作不进该群通知(2026-09-04 用户反馈)。
			if (restoreResult.notifyMainGroups) {
				// 私聊自助解封场景:message.from 即发起解封的用户本人,用 formatUserLabel 输出
				// "用户名(TGID)" 格式,比裸 TGID 更直观(用户反馈);getChatMember 之类的额外 API 不需要。
				for (const { chatId, text } of restoreResult.broadcastPerGroup) {
					try {
						const sent = await sendTelegramMessage(chatId, `用户 ${formatUserLabel(message.from)} 已通过自助解封\n${text}`);
						// 自助解封主群广播纳入自动删除:群内通知 3~6 分钟后由 cron 清扫(用户反馈)。
						await scheduleNoticeAutoDelete(env, chatId, sent);
					} catch (error) {
						// 单群发送失败仅记日志,不中断其余主群的定向通知(与 broadcastToMainGroups 同策略)。
						console.error(`[自助解封广播] 向主群 ${chatId} 发送通知失败:`, error.message);
					}
				}
			}
		} catch (error) {
			console.error('自助解封恢复失败:', error);
			// 兜底:尽力再逐主群恢复一次;仍失败则提示联系管理员
			try {
				const restoreResult = await restoreUserInAllMainGroups(userId, env);
				await sendTelegramMessage(chatId, restoreResult.message);
				if (restoreResult.notifyMainGroups) {
					for (const { chatId, text } of restoreResult.broadcastPerGroup) {
						try {
							const sent = await sendTelegramMessage(chatId, `用户 ${formatUserLabel(message.from)} 已通过自助解封(降级路径)\n${text}`);
							// 自助解封主群广播纳入自动删除:群内通知 3~6 分钟后由 cron 清扫(用户反馈)。
							await scheduleNoticeAutoDelete(env, chatId, sent);
						} catch (error) {
							console.error(`[自助解封广播-降级] 向主群 ${chatId} 发送通知失败:`, error.message);
						}
					}
				}
			} catch (restoreError) {
				console.error('自助解封降级恢复失败:', restoreError);
				await sendTelegramMessage(
					chatId,
					`❌ 解封操作失败，请联系管理员\n\n` +
					`错误详情：\n` +
					`${escapeHtml(String(restoreError.message || restoreError))}`
				);
			}
		}

		// GKY 联网黑名单二次审核上报:命中 → 通知所有主群管理员进行二次审核
		// (系统后台通知 → 广播到所有主群;旧单群版固定发送到 GROUP_ID)
		try {
			const TG黑名单 = await handleBanlist(userId);
			const banlistData = JSON.parse(TG黑名单);
			// 仅在查询成功且确实命中封禁时才上报;查询失败(success:false)静默跳过,不广播、不提及 GKY
			if (banlistData.success && banlistData.banned) {
				const botUsername = await getBotUsername();
				let infoMessage = `⚠️ 注意：您的账号在 GKYbot 联网黑名单中存在封禁记录。\n`;
				infoMessage += `- TGID: <a href="tg://user?id=${banlistData.tgid}">${banlistData.tgid}</a>\n`;
				if (banlistData.reason) infoMessage += `- 封禁原因: ${banlistData.reason}\n`;
				infoMessage += `\n需要群组管理员进行<b><a href="https://t.me/${botUsername}?start=check_${banlistData.tgid}">二次审核</a></b>。`;
				await broadcastToMainGroups(env, infoMessage);
			}
		} catch (error) {
			console.error('GKY 二次审核上报失败:', error.message);
		}
	}
}

// 发送 Telegram 消息
async function sendTelegramMessage(chatId, text, replyMarkup, replyToMessageId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
	const body = {
		chat_id: chatId,
		text: text,
		parse_mode: 'HTML',
		disable_web_page_preview: true
	};

	if (replyMarkup) {
		body.reply_markup = replyMarkup;
	}
	if (replyToMessageId) {
		body.reply_to_message_id = replyToMessageId;
	}

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	const result = await response.json();

	// 添加调试日志
	console.log(`发送消息到 Telegram，状态: ${response.status}, 响应: ${JSON.stringify(result)}`);

	return result;
}

// 应答 inline 按钮的回调,避免按钮一直转圈
async function answerCallbackQuery(callbackQueryId, text, showAlert = false) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`;
	const body = {
		callback_query_id: callbackQueryId
	};
	if (text) {
		body.text = text;
	}
	if (showAlert) {
		body.show_alert = true;
	}

	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (!response.ok || !result.ok) {
			console.error('answerCallbackQuery 返回失败:', JSON.stringify(result));
		}
		return result;
	} catch (error) {
		console.error('answerCallbackQuery 调用失败:', error.message);
		return null;
	}
}

// 编辑已发送的消息文本与按钮(用于 /ad 投票刷新与结束)
async function editMessageText(chatId, messageId, text, replyMarkup) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`;
	const body = {
		chat_id: chatId,
		message_id: messageId,
		text,
		parse_mode: 'HTML',
		disable_web_page_preview: true
	};
	if (replyMarkup !== undefined) {
		body.reply_markup = replyMarkup;
	}

	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (!response.ok || !result.ok) {
			console.error('editMessageText 返回失败:', JSON.stringify(result));
		}
		return result;
	} catch (error) {
		console.error('editMessageText 调用失败:', error.message);
		return null;
	}
}

// 删除消息(用于 /ad 通过后清理被举报广告)
async function deleteMessage(chatId, messageId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/deleteMessage`;
	const body = { chat_id: chatId, message_id: messageId };
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (!response.ok || !result.ok) {
			console.error('deleteMessage 失败:', JSON.stringify(result));
			return false;
		}
		console.log(`[消息删除] 已删除消息 messageId=${messageId} (chatId=${chatId})`);
		return true;
	} catch (error) {
		console.error('deleteMessage 调用失败:', error.message);
		return false;
	}
}

// 登记群内操作结果通知的自动删除(发送成功后调用)。
// - 仅群聊(chatId < 0)登记,私聊通知不登记;
// - 从 sendMessage 返回中取 message_id,缺失则跳过;
// - 永不抛错、绝不阻断主流程:任何异常仅记日志。
async function scheduleNoticeAutoDelete(env, chatId, sentResult) {
	if (!(Number(chatId) < 0)) return;
	const messageId = sentResult?.result?.message_id;
	if (!messageId) return;
	try {
		const ok = await dbAddPendingMessageDeletion(env, chatId, messageId, NOTICE_AUTO_DELETE_DELAY_MS);
		if (ok) {
			console.log(`[自动删除] 已登记通知删除: chat=${chatId} msg=${messageId}`);
		}
	} catch (error) {
		console.error('[自动删除] 登记通知删除失败:', error.message);
	}
}

// 登记一条"已存在"的群内通知消息的自动删除(就地编辑成功后调用)。
// - 与 scheduleNoticeAutoDelete 语义并列、互不替代:后者面向"刚发出的新通知"(message_id 取自
//   sendMessage 返回),本函数面向"已被原地编辑的旧通知"(如入群关键词处罚通知被管理员处置后);
// - 为什么用 message_id 而不是 sentResult:editMessageText 是就地修改已有消息,不产生新的 message_id,
//   编辑前后 message_id 不变;且其返回值不保证是含 message_id 的 Bot API 信封,故直接沿用调用方已有的 id;
// - 仅群聊(chatId < 0)登记,私聊通知不登记;
// - messageId 缺失 / 非正数 → 跳过;
// - 永不抛错、绝不阻断回调主流程:任何异常仅记日志(dbAddPendingMessageDeletion 内部自带 hasDb 判断与 try/catch,
//   无 D1 绑定时静默返回 false);连点导致的重复登记由清扫链路自然收敛(首删成功、后续行 deleteMessage 失败至上限丢弃)。
async function scheduleExistingMessageAutoDelete(env, chatId, messageId) {
	if (!(Number(chatId) < 0)) return;
	const messageIdNum = Number(messageId);
	if (!Number.isFinite(messageIdNum) || messageIdNum <= 0) return;
	try {
		const ok = await dbAddPendingMessageDeletion(env, chatId, messageIdNum, NOTICE_AUTO_DELETE_DELAY_MS);
		if (ok) {
			console.log(`[自动删除] 已登记已存在通知删除: chat=${chatId} msg=${messageIdNum}`);
		}
	} catch (error) {
		console.error('[自动删除] 登记已存在通知删除失败:', error.message);
	}
}

// 清扫到期待删通知:取到期行(≤NOTICE_SWEEP_MAX_BATCH),逐条 deleteMessage;
// 成功 → 移除,失败 → 累加 attempts(达上限由 DB 层丢弃)。整体 try/catch,不抛错。
// - 无 D1 绑定静默降级(ensureDbReady 返回 false 直接 return);
// - 不改动 deleteMessage 语义。
async function runNoticeAutoDeleteSweep(env) {
	const ready = await ensureDbReady(env);
	if (!ready) return;
	try {
		const now = Date.now();
		const due = await dbListDueMessageDeletions(env, now, NOTICE_SWEEP_MAX_BATCH);
		for (const item of due) {
			const deleted = await deleteMessage(item.chat_id, item.message_id);
			if (deleted) {
				await dbRemovePendingMessageDeletion(env, item.id);
			} else {
				await dbFailPendingMessageDeletion(env, item.id);
			}
		}
	} catch (error) {
		console.error(`[自动删除] 清扫失败: ${error.message}`);
	}
}

// Telegram moderation helpers
async function muteChatMember(chatId, userId) {
	// 预检:目标已被封禁(kicked)时禁止禁言——对已封禁用户执行 restrictChatMember 会把
	// "封禁"降级为"受限"(归还查看消息权限,且可重新入群,等于变相解封)。
	// getChatMemberInfo 查询失败/用户从未入群返回 null → 放行走原逻辑
	// (从未入群时 restrictChatMember 会报 PARTICIPANT_ID_INVALID,由调用方既有分支处理)。
	// 注:预检与 restrict 之间存在极小竞态窗口(其他 bot 恰在两步之间封禁),无法完全消除,
	// 但覆盖了确定性场景(nmBot 等已封禁后本 bot 再禁言)。
	const memberInfo = await getChatMemberInfo(chatId, userId);
	if (memberInfo?.status === 'kicked') {
		/** @type {Error & { code?: string }} */
		const error = new Error('TARGET_ALREADY_BANNED: 用户已被封禁,跳过禁言(避免封禁被降级为受限)');
		error.code = 'TARGET_ALREADY_BANNED';
		throw error;
	}

	const url = `https://api.telegram.org/bot${BOT_TOKEN}/restrictChatMember`;
	const body = {
		chat_id: chatId,
		user_id: userId,
		use_independent_chat_permissions: true,
		permissions: {
			can_send_messages: false,
			can_send_audios: false,
			can_send_documents: false,
			can_send_photos: false,
			can_send_videos: false,
			can_send_video_notes: false,
			can_send_voice_notes: false,
			can_send_polls: false,
			can_send_other_messages: false,
			can_add_web_page_previews: false,
			can_change_info: false,
			can_invite_users: false,
			can_pin_messages: false,
			can_manage_topics: false
		}
	};

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	const result = await response.json();
	logBotModeration('telegram-api:restrictChatMember:response', {
		聊天ID: chatId,
		用户ID: userId,
		HTTP状态码: response.status,
		是否成功: result.ok,
		返回说明: result.description
	});

	if (!response.ok || !result.ok) {
		throw new Error(`HTTP error! status: ${response.status}, body: ${JSON.stringify(result)}`);
	}

	console.log(`Muted user ${userId} in chat ${chatId}, response: ${JSON.stringify(result)}`);

	return result;
}

// 永久封禁用户(踢出群组并禁止重新加入)
async function banUserPermanently(chatId, userId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/banChatMember`;
	const body = {
		chat_id: chatId,
		user_id: userId
	};

	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});

	const result = await response.json();

	if (!response.ok || !result.ok) {
		throw new Error(`HTTP error! status: ${response.status}, body: ${JSON.stringify(result)}`);
	}

	console.log(`执行 banUserPermanently，chat=${chatId} user=${userId}, 响应: ${JSON.stringify(result)}`);
	return result;
}

// 用户是否为任一主群的群主/管理员(代理到多主群辅助区 checkIfUserIsAdminInAnyMainGroup):
// 函数名保留(命令入口/DB 钩子等大量调用点沿用);内部按主群 chatId 每 60s 拉一次
// getChatAdministrators 名单缓存,判定成本与用户量无关;获取失败按空名单降级(恒 false,不抛错)。
async function checkIfUserIsAdmin(userId) {
	return await checkIfUserIsAdminInAnyMainGroup(userId);
}

// 管理员身份判定兼容别名(供 DB 层 setGroupAdminChecker 钩子使用):语义 = 任一主群管理员。
// 旧版按单 tgid 缓存打固定 GROUP_ID 的 getChatMember,会造成 Telegram API 配额随用户量放大;
// 多主群版统一走主群管理员名单缓存(见上方 getMainGroupAdminSet),本函数仅作转发,不额外缓存。
async function checkIfUserIsAdminCached(userId) {
	return await checkIfUserIsAdminInAnyMainGroup(userId);
}

// 获取机器人用户名
async function getBotId() {
	if (BOT_ID) {
		return BOT_ID;
	}

	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getMe`;
		const response = await fetch(url);
		const result = await response.json();

		if (response.ok && result.result && result.result.id) {
			BOT_ID = result.result.id;
			if (result.result.username) {
				BOT_USERNAME = result.result.username;
			}
			return BOT_ID;
		}

		console.error('Failed to get bot ID:', result);
		return null;
	} catch (error) {
		console.error('Failed to get bot ID:', error);
		return null;
	}
}

async function getBotUsername() {
	// 如果已经缓存，直接返回
	if (BOT_USERNAME) {
		return BOT_USERNAME;
	}

	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getMe`;
		const response = await fetch(url);
		const result = await response.json();

		if (response.ok && result.result && result.result.username) {
			if (result.result.id) {
				BOT_ID = result.result.id;
			}
			BOT_USERNAME = result.result.username;
			console.log(`机器人用户名: ${BOT_USERNAME}`);
			return BOT_USERNAME;
		} else {
			console.error('获取机器人信息失败:', result);
			return 'CM_Unban_bot'; // 失败时返回默认值
		}
	} catch (error) {
		console.error('获取机器人用户名时出错:', error);
		return 'CM_Unban_bot'; // 失败时返回默认值
	}
}

// 获取群组信息:多主群参数化版定义于多主群核心辅助区(上方 getGroupInfo(chatId),
// 默认首个主群,兼容旧调用方无参);此处旧单群固定 GROUP_ID + GROUP_TITLE/GROUP_USERNAME
// 全局缓存版已废弃删除(避免同名函数后者覆盖前者导致 chatId 参数化失效)。

async function handleBanlist(chatId) {
	function parseBanlistHTML(html, tgid) {
		// 检查是否没有封禁记录
		const noRecordPattern = /并沒有封鎖記錄|has no ban record/;
		if (noRecordPattern.test(html)) {
			return {
				success: true,
				banned: false,
				tgid: tgid,
				message: '此TG帳號并沒有封鎖記錄 / This TG account has no ban record'
			};
		}

		// 提取封禁信息(默认不预设 banned:true;仅当确实命中至少一个封禁字段时才判定为已封禁,
		// 避免 GKYbot 返回 502 错误页等无法识别内容时被误判为已封禁)
		const result = {
			success: false,
			banned: false,
			tgid: null,
			chatId: null,
			msgId: null,
			reason: null,
			info: null,
			recordedDate: null
		};

		// 提取 Recorded Date
		const dateMatch = html.match(/Recorded Date:\s*([^<]+)/);
		if (dateMatch) {
			result.recordedDate = dateMatch[1].trim();
		}

		// 提取 TGID
		const tgidMatch = html.match(/<strong>TGID:<\/strong>\s*(\d+)/);
		if (tgidMatch) {
			result.tgid = tgidMatch[1];
		}

		// 提取 ChatID
		const chatIdMatch = html.match(/<strong>ChatID:<\/strong>\s*(-?\d+)/);
		if (chatIdMatch) {
			result.chatId = chatIdMatch[1];
		}

		// 提取 MsgID
		const msgIdMatch = html.match(/<strong>MsgID:<\/strong>\s*(\d+)/);
		if (msgIdMatch) {
			result.msgId = msgIdMatch[1];
		}

		// 提取 Reason
		const reasonMatch = html.match(/<strong>Reason:<\/strong>\s*([^<]+)/);
		if (reasonMatch) {
			const rawReason = reasonMatch[1].trim();
			// 映射封禁原因为中文
			const reasonMap = {
				'SpamGP': '群众举报',
				'ExReply': '违规转发',
				'Ad Image': '违规图片',
				'UserName': '违规用户名/签名'
			};
			result.reason = reasonMap[rawReason] || rawReason;
		}

		// 提取 Info (封禁的消息内容)
		const infoMatch = html.match(/<strong>Info:<\/strong><\/p>\s*([^<]+(?:<br[^>]*>[^<]*)*)/);
		if (infoMatch) {
			// 清理 HTML 标签并提取文本内容
			let info = infoMatch[1];
			info = info.replace(/<br\s*\/?>/gi, '\n'); // 将 <br> 替换为换行符
			info = info.replace(/<[^>]+>/g, ''); // 移除其他 HTML 标签
			info = info.trim();
			result.info = info;
		} else {
			// 尝试另一种匹配模式,匹配 Info 后的内容直到 </p> 或 <br>
			const infoMatch2 = html.match(/<strong>Info:<\/strong><\/p>\s*([\s\S]*?)<br>/);
			if (infoMatch2) {
				let info = infoMatch2[1];
				info = info.replace(/<br\s*\/?>/gi, '\n');
				info = info.replace(/<[^>]+>/g, '');
				info = info.trim();
				result.info = info;
			}
		}

		// 校验:页面既非"无记录",又未提取到任何封禁字段 → 无法识别(大概率是错误页/异常内容),
		// 返回失败结构,绝不默认 banned:true
		const hasBanField = result.recordedDate !== null || result.tgid !== null ||
			result.chatId !== null || result.msgId !== null ||
			result.reason !== null || result.info !== null;
		if (!hasBanField) {
			return {
				success: false,
				banned: false,
				tgid: tgid,
				chatId: null,
				msgId: null,
				reason: null,
				info: null,
				recordedDate: null,
				error: '无法识别 GKYbot 返回内容'
			};
		}

		// 至少命中一个真实封禁字段 → 判定为已封禁
		result.success = true;
		result.banned = true;

		return result;
	}

	if (!chatId) {
		return JSON.stringify({
			success: false,
			error: 'Missing tgid parameter'
		});
	}

	// 访问原始的 banlist API(网络异常/非 2xx 一律视为查询失败,显式返回 banned:false,绝不误判为已封禁)
	const targetUrl = `https://gkybot.gmeow.cc/banlist?tgid=${chatId}`;
	try {
		const response = await fetch(targetUrl);
		if (!response.ok) {
			// 502/500 等错误页不能送进解析器(否则会被误判);仅记日志便于线上观测,不进用户可见文案
			console.error(`GKYbot 查询失败: HTTP ${response.status} (tgid=${chatId})`);
			return JSON.stringify({ success: false, banned: false, tgid: chatId, error: 'GKYbot 返回 HTTP ' + response.status });
		}
		const html = await response.text();

		// 解析 HTML 内容
		const result = parseBanlistHTML(html, chatId);

		return JSON.stringify(result);
	} catch (error) {
		// 异常不得上抛给调用方,统一返回同构失败 JSON
		console.error(`GKYbot 查询异常: ${error.message} (tgid=${chatId})`);
		return JSON.stringify({ success: false, banned: false, tgid: chatId, error: error.message });
	}
}

// 通过群组ID获取群组信息
async function getChatInfoFromId(chatId) {
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChat`;
		const body = {
			chat_id: chatId
		};

		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});

		const result = await response.json();

		if (response.ok && result.result) {
			const title = result.result.title || result.result.first_name || null;
			const username = result.result.username;

			// 构建返回对象
			const info = {
				title: title
			};

			// 如果有用户名，构建链接
			if (username) {
				info.link = `https://t.me/${username}`;
			}

			return info;
		} else {
			console.error('获取群组信息失败:', result);
			return null;
		}
	} catch (error) {
		console.error('获取群组信息时出错:', error);
		return null;
	}
}

// ========================================================
// /ad 举报投票 - 实现函数
// ========================================================

function isAdCommand(text) {
	if (!text) {
		return false;
	}
	const trimmed = text.trim();
	// 接受 /ad 和 /ad@任意机器人用户名,与 /spam 解析规则保持一致
	return /^\/ad(?:@[^\s]+)?(?:\s|$)/i.test(trimmed);
}

function parseAdCommand(text) {
	if (!text) {
		return null;
	}
	const trimmed = text.trim();
	const match = trimmed.match(/^\/ad(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i);
	if (!match) {
		return null;
	}
	const args = (match[1] || '').trim();
	return {
		args,
		firstArg: args.split(/\s+/)[0] || ''
	};
}

// 快照化一个 Telegram user 对象,便于 KV 持久化与跨会话显示
function snapshotTelegramUser(user) {
	if (!user || user.id === undefined || user.id === null) {
		return null;
	}
	return {
		id: user.id,
		firstName: user.first_name || '',
		lastName: user.last_name || '',
		username: user.username || '',
		bio: user.bio || '',
		isBot: Boolean(user.is_bot)
	};
}

// 把 snapshot 转回 Telegram user 形状,以便复用 formatUserMention
function snapshotToTelegramUser(snap) {
	if (!snap || snap.id === undefined || snap.id === null) {
		return null;
	}
	return {
		id: snap.id,
		first_name: snap.firstName || '',
		last_name: snap.lastName || '',
		username: snap.username || '',
		bio: snap.bio || '',
		is_bot: Boolean(snap.isBot)
	};
}

// 拼接被举报用户的资料文本(昵称/用户名/简介),用于发给 AI 判断。
// 广告常把推广内容藏匿在昵称和简介里,故一并纳入判断范围。
function buildUserProfileText(snap) {
	if (!snap) {
		return '';
	}
	const parts = [];
	const displayName = [snap.firstName, snap.lastName].filter(Boolean).join(' ') || snap.username || '';
	if (displayName) {
		parts.push(`昵称: ${displayName}`);
	}
	if (snap.username) {
		parts.push(`用户名: @${snap.username}`);
	}
	if (snap.bio) {
		parts.push(`个人简介: ${snap.bio}`);
	}
	return parts.join('\n');
}

// 尽力获取用户简介:getChatMember 的 User 对象不含 bio,
// 仅当被举报人私聊过本机器人时,getChat(chat_id=user_id) 才可能返回 bio。
// 失败静默返回 null,不阻塞主流程。
async function fetchUserBio(userId) {
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChat`;
		const body = { chat_id: String(userId) };
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (response.ok && result?.ok && result.result?.bio) {
			return String(result.result.bio).slice(0, 200);
		}
		return null;
	} catch (error) {
		console.log('[/ad] 获取用户简介失败(不影响主流程):', error.message);
		return null;
	}
}

// 渲染一条投票人列表(逗号分隔的可点击 mention),空列表显示"无"
function formatVoterList(voters) {
	if (!Array.isArray(voters) || voters.length === 0) {
		return '无';
	}
	const mentions = voters
		.map((snap) => formatUserMention(snapshotToTelegramUser(snap)))
		.filter(Boolean);
	if (mentions.length === 0) {
		return '无';
	}
	return mentions.join(', ');
}

async function getAdVoteState(env, voteToken) {
	if (!env.KV) {
		return null;
	}
	try {
		const raw = await env.KV.get(`ad_vote:${voteToken}`, { type: 'json' });
		return raw;
	} catch (error) {
		console.error('[/ad] 读取投票状态失败:', error.message);
		return null;
	}
}

async function saveAdVoteState(env, state) {
	if (!env.KV) {
		return false;
	}
	const key = state.voteToken || `msg_${state.messageId}`;
	try {
		await env.KV.put(`ad_vote:${key}`, JSON.stringify(state), {
			expiration_ttl: AD_VOTE_TTL_SECONDS
		});
		// 进行中投票索引联动(2026-09-09 /ad 防重):投票 state 落地成功后——
		// 未完结(创建/投票刷新)→ 写/刷新索引供 handleAdCommand 拦截同群同目标的重复举报;
		// 已完结(finalizeAdVote 通过/否决/放弃/管理员否决统一置 finalized=true 后走此保存)→ 清理索引,
		// 允许后续重新发起举报。两操作失败均由各自 helper 记日志并由索引 TTL 兜底,不阻断主流程。
		if (state.finalized) {
			await clearActiveAdVoteIndex(env, state.chatId, state.targetUserId);
		} else if (state.chatId && state.targetUserId && state.voteToken) {
			await saveActiveAdVoteIndex(env, state.chatId, state.targetUserId, state.voteToken);
		}
		return true;
	} catch (error) {
		console.error('[/ad] 保存投票状态失败:', error.message);
		return false;
	}
}

// ---- /ad 进行中投票索引(ad_vote_active:<chatId>:<targetUserId> → voteToken) ----
// 用途:同一目标用户在同一主群的举报投票未完结期间,阻止重复发起(防票数分裂/重复处理)。
// 读写统一收敛在 saveAdVoteState 内联动:投票 state 落地成功后,未完结 → 写/刷新索引(创建/投票刷新路径),
// 已完结 → 清理索引(finalizeAdVote 通过/否决/放弃/管理员否决路径);清理失败或极端残留由下方 TTL 兜底过期。
// 注:常量就近定义于本区而非顶部 AD_VOTE_* 常量区——仅 saveActiveAdVoteIndex 使用,且避免扩大顶部改动面。
// env.KV 未绑定时全部静默降级,不阻断主流程。
const AD_VOTE_ACTIVE_INDEX_TTL_SECONDS = 2 * 60 * 60; // 进行中投票索引 TTL 兜底(投票显示时限1小时+缓冲);finalize 正常清理,残留靠 TTL 过期

// 读取某主群某目标用户的进行中投票索引,返回 voteToken;未绑定 KV/未写入/异常均返回 null
async function getActiveAdVoteIndex(env, chatId, targetUserId) {
	if (!env.KV) {
		return null;
	}
	try {
		const token = await env.KV.get(`ad_vote_active:${chatId}:${targetUserId}`);
		return token || null;
	} catch (error) {
		console.error('[/ad] 读取进行中投票索引失败(按无进行中投票处理):', error.message);
		return null;
	}
}

// 写入进行中投票索引;失败仅记日志并返回 false,不阻断投票主流程(残留由 TTL 兜底)
async function saveActiveAdVoteIndex(env, chatId, targetUserId, voteToken) {
	if (!env.KV) {
		return false;
	}
	try {
		await env.KV.put(`ad_vote_active:${chatId}:${targetUserId}`, voteToken, {
			expiration_ttl: AD_VOTE_ACTIVE_INDEX_TTL_SECONDS
		});
		return true;
	} catch (error) {
		console.error('[/ad] 写入进行中投票索引失败:', error.message);
		return false;
	}
}

// 清理进行中投票索引(投票完结时调用);失败仅记日志,由索引 TTL 兜底过期
async function clearActiveAdVoteIndex(env, chatId, targetUserId) {
	if (!env.KV) {
		return;
	}
	try {
		await env.KV.delete(`ad_vote_active:${chatId}:${targetUserId}`);
	} catch (error) {
		console.error('[/ad] 清理进行中投票索引失败(由索引 TTL 兜底):', error.message);
	}
}

// ---- /ad 评级中预登记索引(ad_vote_pending:<chatId>:<targetUserId> → { reportedMessageId, pendingApprovers }) ----
// 用途:第一条举报尚在 AI 评级中(投票 state 尚未创建)时,第二人对**同一条消息**的重复举报
// 无法转赞成票(active 索引不存在),故先预登记其赞成票快照;评级完成创建投票时自动合入
// (合票逻辑见 handleAdCommand 内 state 构造后段落);评级收尾(无害/无法评级)则清理失效。
// 注:常量就近定义于本区而非顶部 AD_VOTE_* 常量区——仅 saveAdVotePendingIndex 使用,且避免扩大顶部改动面。
// env.KV 未绑定时全部静默降级,不阻断主流程。
const AD_VOTE_PENDING_INDEX_TTL_SECONDS = 10 * 60; // 评级窗口 TTL(覆盖 AI 评级耗时+缓冲);正常由创建投票合票/收尾清理,残留靠 TTL 过期

// 读取某主群某目标用户的评级中预登记索引,返回 { reportedMessageId, pendingApprovers };
// 未绑定 KV/未写入/异常均返回 null(风格与 getActiveAdVoteIndex 一致)
async function getAdVotePendingIndex(env, chatId, targetUserId) {
	if (!env.KV) {
		return null;
	}
	try {
		const data = await env.KV.get(`ad_vote_pending:${chatId}:${targetUserId}`, { type: 'json' });
		return data || null;
	} catch (error) {
		console.error('[/ad] 读取评级中预登记索引失败(按无预登记处理):', error.message);
		return null;
	}
}

// 写入评级中预登记索引初始结构(仅 handleAdCommand 在 willRunAi 时调用,标记评级窗口开启);
// 失败仅记日志并返回 false,不阻断评级主流程(残留由 TTL 兜底)
async function saveAdVotePendingIndex(env, chatId, targetUserId, reportedMessageId) {
	if (!env.KV) {
		return false;
	}
	try {
		const payload = { reportedMessageId: reportedMessageId || null, pendingApprovers: [] };
		await env.KV.put(`ad_vote_pending:${chatId}:${targetUserId}`, JSON.stringify(payload), {
			expiration_ttl: AD_VOTE_PENDING_INDEX_TTL_SECONDS
		});
		return true;
	} catch (error) {
		console.error('[/ad] 写入评级中预登记索引失败:', error.message);
		return false;
	}
}

// 向评级中预登记索引追加一张赞成票快照(同一条消息的重复举报转赞成票);
// 旧索引不存在(评级窗口已关闭)返回 false;追加按 id 去重;失败仅记日志,不阻断主流程
async function addAdVotePendingApprover(env, chatId, targetUserId, userSnapshot) {
	if (!env.KV) {
		return false;
	}
	try {
		const pending = await env.KV.get(`ad_vote_pending:${chatId}:${targetUserId}`, { type: 'json' });
		if (!pending || !Array.isArray(pending.pendingApprovers)) {
			return false;
		}
		if (userSnapshot && !pending.pendingApprovers.some((v) => String(v.id) === String(userSnapshot.id))) {
			pending.pendingApprovers.push(userSnapshot);
		}
		await env.KV.put(`ad_vote_pending:${chatId}:${targetUserId}`, JSON.stringify(pending), {
			expiration_ttl: AD_VOTE_PENDING_INDEX_TTL_SECONDS
		});
		return true;
	} catch (error) {
		console.error('[/ad] 追加评级中预登记赞成票失败:', error.message);
		return false;
	}
}

// 清理评级中预登记索引(创建投票合票完成 / 评级收尾时调用);失败仅记日志,由索引 TTL 兜底过期
async function clearAdVotePendingIndex(env, chatId, targetUserId) {
	if (!env.KV) {
		return;
	}
	try {
		await env.KV.delete(`ad_vote_pending:${chatId}:${targetUserId}`);
	} catch (error) {
		console.error('[/ad] 清理评级中预登记索引失败(由索引 TTL 兜底):', error.message);
	}
}

// ---- /add_ad_admin /del_ad_admin 热心群友白名单 ----

async function getAdAdminList(env) {
	// D1 优先:绑定数据库后走 DB 层(can_report 字段);未绑定则回退 KV
	if (isDbReady(env)) {
		return await dbGetAdAdminList(env);
	}

	if (!env.KV) return [];
	try {
		const list = await env.KV.get('ad_admin_list', { type: 'json' });
		return Array.isArray(list) ? list : [];
	} catch (error) {
		console.error('[/ad] 读取 ad_admin_list 失败:', error.message);
		return [];
	}
}

async function saveAdAdminList(env, list) {
	// D1 优先:绑定数据库后走 DB 层;未绑定则回退 KV
	if (isDbReady(env)) {
		return await dbSaveAdAdminList(env, list);
	}

	if (!env.KV) return false;
	try {
		await env.KV.put('ad_admin_list', JSON.stringify(list));
		return true;
	} catch (error) {
		console.error('[/ad] 保存 ad_admin_list 失败:', error.message);
		return false;
	}
}

async function isAdAllowlisted(env, userId) {
	// D1 优先:单行查询 can_report(免整表扫描);未绑定则回退 KV 数组
	if (isDbReady(env)) {
		return await dbIsAdAllowlisted(env, userId);
	}

	const list = await getAdAdminList(env);
	return list.some((id) => String(id) === String(userId));
}

// 脱敏显示名:只保留首字符和尾字符,中间固定用 *** 替代。
// 必须用 Array.from 按 Unicode 码点拆分,否则 emoji / 生僻字(如"𠮷")会被截断成乱码。
function maskDisplayName(name) {
	if (name === undefined || name === null) {
		return '';
	}
	const chars = Array.from(String(name));
	if (chars.length === 0) {
		return '';
	}
	if (chars.length === 1) {
		return '***'; // 单字符无"首尾"之分,整体隐藏最安全
	}
	return chars[0] + '***' + chars[chars.length - 1];
}

// 构造被举报人显示文本。
// mask=false:显示完整名称(投票进行中/被否决时,群成员需看到完整名称再投票);
// mask=true :投票通过确认其为广告号后,名称本身很可能含广告内容,需脱敏显示,防止广告二次传播。
function buildAdTargetText(state, mask) {
	if (!mask) {
		return formatUserMention(snapshotToTelegramUser(state.targetUserSnapshot))
			|| `<code>${escapeHtml(state.targetUserId)}</code>`;
	}
	const snap = state.targetUserSnapshot;
	const displayName = [snap?.firstName, snap?.lastName].filter(Boolean).join(' ')
		|| snap?.username || '';
	if (!displayName) {
		// 无显示名称时回退为 TGID,TGID 本身无广告内容,不脱敏
		return `<code>${escapeHtml(state.targetUserId)}</code>`;
	}
	// 脱敏后仍保留可点击链接,方便管理员核对
	return `<a href="tg://user?id=${escapeHtml(state.targetUserId)}">${escapeHtml(maskDisplayName(displayName))}</a>`;
}

// 从模型 ID 中提取用于展示的短名:取最后一个 '/' 之后的子串(如 '@cf/zai-org/glm-4.7-flash' → 'glm-4.7-flash');
// 若不含 '/' 则原样返回;空/非字符串返回空串(调用方据此不渲染「评级模型:」行)。
function extractAiModelShortName(modelId) {
	const s = String(modelId == null ? '' : modelId).trim();
	if (!s) return '';
	const idx = s.lastIndexOf('/');
	return idx === -1 ? s : s.slice(idx + 1);
}

function buildAdVoteMessageText(state) {
	const isApproved = state.result === 'approved';
	const isRejected = state.result === 'rejected';
	const isCancelled = state.result === 'cancelled';

	const approverCount = state.approvers.length;
	const rejecterCount = state.rejecters.length;

	const deadlineDate = new Date(state.deadlineAt * 1000 + 8 * 3600 * 1000); // 北京时间
	const pad = (n) => String(n).padStart(2, '0');
	const deadlineStr = `${deadlineDate.getUTCFullYear()}-${pad(deadlineDate.getUTCMonth() + 1)}-${pad(deadlineDate.getUTCDate())} ${pad(deadlineDate.getUTCHours())}:${pad(deadlineDate.getUTCMinutes())}:${pad(deadlineDate.getUTCSeconds())}`;

	let resultLine = '';
	if (state.finalized) {
		if (isApproved) {
			resultLine = '💀 <b>举报通过</b>\n';
		} else if (isRejected) {
			resultLine = '❎ <b>已被否决</b>\n';
		} else if (isCancelled) {
			resultLine = '🗑️ <b>发起人已放弃举报</b>\n';
		}
	}

	let vetoLine = '';
	if (state.vetoedBy) {
		const vetoerText = formatUserMention(snapshotToTelegramUser(state.vetoedBy))
			|| `<code>${escapeHtml(state.vetoedBy.id)}</code>`;
		vetoLine = `⚡ 管理员 ${vetoerText} 一票${isApproved ? '通过' : '否决'}\n`;
	}

	const statusLine = state.finalized ? '<i>已结束。</i>' : '<i>进行中...</i>';

	// 投票通过确认其为广告号后,名称本身很可能含广告内容,需脱敏显示,防止广告二次传播
	const mask = state.finalized && isApproved;
	const targetText = buildAdTargetText(state, mask);
	const creatorText = formatUserMention(snapshotToTelegramUser(state.creatorUserSnapshot))
		|| `<code>${escapeHtml(state.creatorUserId)}</code>`;

	let actionLine = '';
	if (state.finalized && isApproved) {
		actionLine = `\n✅ <b>已封禁:</b> ${targetText}\n`;
	} else if (state.finalized && isRejected) {
		actionLine = `\n❎ <i>举报未通过，未处理</i>\n`;
	} else if (state.finalized && isCancelled) {
		actionLine = `\n🚫 <i>发起人放弃举报，未处理</i>\n`;
	}

	// 威胁评级与生效阈值(兼容旧 KV 状态:无评级字段时按 C 可疑 / 存储阈值兜底)
	const rating = AD_THREAT_RATINGS[state.threatLevel] || AD_THREAT_RATINGS.C;
	const threatLabel = state.threatLabel || rating.label;
	// 旧 KV 状态可能无 threatScore(或存 null);仅有数值分数时在评级后追加" · N 分"
	const threatScoreText = (typeof state.threatScore === 'number' && Number.isFinite(state.threatScore))
		? ` · ${state.threatScore} 分`
		: '';
	// 旧 KV 状态可能无 aiLatencyMs(2026-09-08 新增);仅有非负有限数值耗时(assessThreatWithAI 返回 latencyMs)时
	// 在分数片段之后追加" · 耗时 N ms",便于观察模型响应速度;向后兼容,不做旧 KV 迁移
	const threatLatencyText = (typeof state.aiLatencyMs === 'number' && Number.isFinite(state.aiLatencyMs) && state.aiLatencyMs >= 0)
		? ` · 耗时 ${Math.round(state.aiLatencyMs)} ms`
		: '';
	// 旧 KV 状态可能无 threatReason;仅有非空理由时在评级行下方插入 spoiler 折叠行(点击展开)
	const threatReasonText = (typeof state.threatReason === 'string' && state.threatReason.trim())
		? `\n<b>评级理由:</b> <tg-spoiler>${escapeHtml(state.threatReason.trim())}</tg-spoiler>`
		: '';
	// 旧 KV 状态可能无 aiModel(2026-09-08 新增);仅当状态里存在非空 aiModel 时,在「评级理由:」spoiler 行之后
	// 追加一行「评级模型:」,展示实际产出该评级的模型短名(取最后一个 '/' 之后,便于识别由哪个模型落定)
	const threatModelText = (typeof state.aiModel === 'string' && state.aiModel.trim())
		? `\n<b>评级模型:</b> <code>${escapeHtml(extractAiModelShortName(state.aiModel))}</code>`
		: '';
	const threshold = state.threshold || AD_VOTE_THRESHOLD;
	const rejectThreshold = (typeof state.rejectThreshold === 'number' && Number.isFinite(state.rejectThreshold))
		? state.rejectThreshold
		: Math.max(1, AD_VOTE_MAX_VOTES - threshold);

	return `⚠️ <b>#广告举报</b>
${resultLine}${vetoLine}
<b>被举报人:</b> ${targetText}
<b>被举报ID:</b> <code>${escapeHtml(state.targetUserId)}</code>
<b>发起人:</b> ${creatorText}

<b>威胁评级:</b> <b>${escapeHtml(threatLabel)}</b>${threatScoreText}${threatLatencyText}${threatReasonText}${threatModelText}
<b>截止时间:</b> <code>${escapeHtml(deadlineStr)}</code>

<b>赞成:</b> ${approverCount}/${threshold}
<b>反对:</b> ${rejecterCount}/${rejectThreshold}

<b>赞成:</b> ${formatVoterList(state.approvers)}
<b>反对:</b> ${formatVoterList(state.rejecters)}
${actionLine}
${statusLine}`;
}

function buildAdVoteInlineKeyboard(voteToken, state) {
	const threshold = state.threshold || AD_VOTE_THRESHOLD;
	const rejectThreshold = state.rejectThreshold || threshold;
	return {
		inline_keyboard: [[
			{
				text: `赞成 ${state.approvers.length}/${threshold}`,
				callback_data: `${AD_VOTE_BUTTON_PREFIX}A:${voteToken}`
			},
			{
				text: `反对 ${state.rejecters.length}/${rejectThreshold}`,
				callback_data: `${AD_VOTE_BUTTON_PREFIX}R:${voteToken}`
			}
		]]
	};
}

// ---- AI 威胁评级 ----

// 分数 → 档对象兜底(level 缺失/非法时的兼容路径):由分数落在哪个档的 [minScore,maxScore] 区间返回对应档。
// 分数区间由 AD_THREAT_RATINGS 数据驱动,不在此硬编码边界;0~100 已被 6 档无重叠全覆盖,
// 理论不存在未命中,兜底返回最低档 E(无害)。
function scoreToRating(score) {
	const ratings = Object.keys(AD_THREAT_RATINGS).map((key) => AD_THREAT_RATINGS[key]);
	for (const rating of ratings) {
		if (score >= rating.minScore && score <= rating.maxScore) return rating;
	}
	return AD_THREAT_RATINGS.E;
}

// 构造发给 AI 的 system prompt:将群规按分隔符拆分为编号列表(便于 AI 在 reason 中引用编号),
// 并告知决策树/评级标准/输出格式,要求只输出 JSON。
// 群规拆分规则:按 顿号(、)、管道符(|)、中文/英文逗号(，,)、中文/英文分号(；;)、换行 拆分;
// 拆分后不足 2 项时(如管理员自定义单段长文本)回退用原文。
function buildAiSystemPrompt(groupRules) {
	const parts = String(groupRules || '')
		.split(/[、，,;；\n|]/)
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	let numberedRules = groupRules;
	if (parts.length >= 2) {
		numberedRules = parts.map((item, index) => `${index + 1}. ${item}`).join('\n');
	}
	return `你是群管理员举报审核助手。群规如下（编号供引用）：
${numberedRules}

反误伤优先原则（最高优先级，先于反规避识别与决策树执行；避免把普通用户误判为 S 极危）：被举报人若**无变现目标**（无返利/无低价/无出售/无教程/无资源/无具体投资诱导），则：
- 不得仅凭谐音/暗语/字面联想到 S 极危（诈骗/硬核NSFW/涉政/邪教/人肉威胁）；
- 群内"求币/求带/求资源/大佬们/带带我"等口癖不视为违规；
- 昵称/简介仅是口癖/昵称重复/卖萌/无变现目标，不算引流钩子；
- 当存在多个合理解读时，选择更保守的评级（宁漏勿杀）。
- 含 NSFW 元素的 emoji/头像/昵称/简介(比基尼/泳装/内衣/胸罩/表情/艺术照/动漫/二次元等)属个人偏好或审美表达,**不直接视为违规证据**;仅当头像/昵称/简介本身含明确引流意图(联系方式/主页引导/交易/暗号指向变现)才算钩子。
- 群内玩笑/口癖/吐槽/讽刺(含 bot 命令名 ad/spam/ban 字样)、纯 emoji 表情、单字符或短词起哄,均不视为违规,也不视为规避广告。
- 当被举报人**无变现目标**且消息内容为**纯 emoji / 玩笑 / 口癖 / 简短调侃**时,直接判 E 无害(0~20 分),无需走决策树 c/d。

回复引用语境说明（2026-09-08 新增；仅当输入含"被举报消息回复引用的他人消息内容"标注块时适用）：
- 该内容来自他人消息，不是被举报人发送的原文，不得仅凭引用内容本身对被举报人定档；
- 评级以被举报人自身文本为准：自身文本无害、仅对广告做普通回复互动且无自身引流/变现意图 → 不得因引用内容升档（仍先经反误伤优先原则过滤）；
- 若自身文本与引用内容配合形成协同推广（跟评引流/接话揽客/暗号互动/复述广告要点），按反规避识别处理，能认定广告/引流意图的不得低于 B。

反规避识别（须先经反误伤优先原则过滤，再识别规避手法并把刻意规避的字面还原为真实意图，最后走决策树定档）：
- 判定对象是"被举报资料整体"：以消息文字为主；若同时提供被举报用户昵称/用户名/简介/头衔，一并纳入判断。其中的广告、引流、联系方式、主页引导和暗语同样计入违规；但不得依据身份/职业等正常信息（如"自由职业""博主"）判违规。
- 识别以下规避手法；识别到后按还原出的真实意图定档，并在 reason 中点明规避词及其含义（如"竹叶=主页"）：
  ① 谐音/错别字/同音字：如"竹叶"=主页，"薇/威/葳/薇芯/威杏"=微信；
  ② 拼音缩写：如 vx/VX/wx/WX/V=微信，tb=淘宝，zfb=支付宝，yy=语音；
  ③ emoji 替代：如 🛰️/💬/📱 代"微信/联系"，🔗/📣 代"链接/广告/公告"；
  ④ 符号拆解/混排：词内插入空格、横线、点、繁体/异体字干扰识别，如"微 信""微-信""v/x""薇❤信"；
  ⑤ 隐喻代称/行话暗语：如"私我/加我/上车/带飞/懂的都懂/看主页/主页有惊喜"引导私聊或跳主页；品牌与违禁物常用代称规避敏感词，如"葡桃"=苹果，"茶叶/资源/福利/教程"=商品或灰产；虚拟货币投资引流常用代称与变体字，如"幣圖群/币图群/币圈群/合约群/带单群/一级市场"=投资荐币群，"老师/主理人/带单"=荐币带单者；"主贡曲/主推/挺牛逼的/带你吃肉/超稳"等夸赞语配合@具体账号或群名，实为拉人进投资群的引流话术。
- 资料同时出现 引流钩子（加好友/私聊/点链接/看主页）+ 变现目标（返利/兼职/福利/资源/出教程/比官网便宜）即可认定广告/引流意图，即使关键词被规避改写。
- 昵称/简介/头衔本身即引流钩子（如昵称就叫"加我领福利"）同样视为规避，按真实意图定档；但若仅为口癖/昵称重复/卖萌且无变现目标，不算引流钩子（见反误伤优先原则）。

判定步骤（决策树，严格按顺序执行；先定档，再在档内按严重程度给分）：
a. 是否明确违反任一编号群规？
   - 完全未违反且无任何不适语气/轻微不适 → E（0~20 分），reason 写"未违反群规"；
   - 纯 emoji 消息、群内玩笑/口癖/起哄/吐槽(含 bot 命令名 ad/spam/ban)、单字符或短词表达,不视为违反群规,直接归 E；
b. 疑似违规/擦边/证据不足（疑似广告、疑似软广、疑似引战等）→ C（41~60 分）；
   不要因为"可能""疑似"而升到 B 或更高；截断导致无法判断时也选 C；
   例外：疑似违规且识别到规避手法（谐音/错别字/拼音缩写/emoji 替代/符号拆解/隐喻代称/昵称简介暗语之一，见"反规避识别"）→ 升为 B（61~75 分）：疑似+刻意规避比普通疑似更可疑；
   例外前提：升 B 须能认定广告/引流意图（有变现目标等佐证）；仅有规避字面、无变现目标佐证的疑似广告/引流仍按 C 处理（宁漏勿杀）；
c. 明确违规，且性质命中恶性清单（诈骗/硬核NSFW/涉政/邪教/人肉威胁/恶意骚扰）→ S（91~100 分）或 A（76~90 分）：
   明确证据门槛：判 S 极危必须有明确证据——具体链接/图片/已实施行为（实际诈骗话术/诈骗平台/违规图片/涉政文字/已发出的具体威胁等）；情节极重、针对多目标、批量刷屏 → S；
   硬核NSFW 类：必须为**实际色情内容**——露骨的性行为描写、性器官描写、裸聊/卖淫/色情交易/换妻/色情网站引流等;**仅 emoji/头像/昵称/简介含 NSFW 元素(比基尼/泳装/内衣/胸罩/艺术照/动漫)不算** S 极危证据,至多判 A(76~90)或更低。
   S 极危的所有恶性类别(诈骗/硬核NSFW/涉政/邪教/人肉)都必须有可被"具体词/具体链接/具体图片/具体行为"佐证的实质内容;**仅靠 emoji/头像/昵称/文字暗示/字面联想不得升 S**。
   仅凭暗示/暗语/谐音/字面联想到恶性清单、无上述具体证据 → 不得判 S，至多 A（76~90 分）；
   其余明确恶性但未到极重 → A；
d. 明确违规，但不在恶性清单（一般违规：广告推销/引战/嘲讽引战/软色情）→ B（61~75 分）；
   含规避手法的明确广告/引流 → B 偏高段（70~75）；叠加辱骂/骚扰 → 升 A；
   疑似诈骗但无具体证据（链接/图片/平台）→ 仍按 d 判 B 偏高段（不得升 S/A）；
   虚拟货币/区块链投资引流：拉人进币圈/合约/带单类投资群（含"幣圖群/币图群"等变体代称）、@荐币"老师"/带单账号、推荐投资社群或交易所 → 属"具体投资诱导"型变现目标，与推荐语/@账号等引流钩子配合即认定广告引流意图 → B 偏高段（70~75）；话术叠加稳赚不赔/保本/晒收益/内幕消息 → 升 A（76~90）；含具体诈骗平台链接/已实施诈骗行为 → 按恶性清单 c 判 S；
   反例（防误伤）：仅正常讨论币价行情/自己的持仓/行业新闻，无拉群、无@荐币账号、无联系方式等主动引流钩子 → 不按投资诱导处理（按 a/e 判 E/D）；群友被动"求带/求带单/求资源"属口癖，见反误伤优先原则。
e. 未违反群规但语气不佳/轻微不适（不构成实质违规）→ D（21~40 分）；不得因语气升到 C 或更高；仅 emoji 表达情绪/玩笑/吐槽,不构成实质违规,不视为引战。

评级标准（level 决定投票门槛；score 只用于档内区分轻重，必须落在所选 level 的区间内）：
- S 极危（91~100）：恶性且明确（诈骗/硬核NSFW/涉政/邪教/人肉威胁等），越接近 100 越重
- A 高危（76~90）：恶意骚扰/广告+辱骂叠加/软色情等较严重违规，越接近 90 越重
- B 危险（61~75）：广告推销/引战/嘲讽引战等一般违规，越接近 75 越重；疑似+规避手法、明确广告+规避手法 不得低于 B（见反规避识别；前提是存在变现目标/可认定的广告引流意图，无变现目标佐证的疑似广告/引流不直接判 B，按 C 处理，见反误伤优先原则）
- C 可疑（41~60）：疑似擦边/疑似广告/疑似引战，证据不足；越接近 60 嫌疑越强
- D 低危（21~40）：语气不佳/轻微不适，不构成违规；越接近 40 越接近违规边界
- E 无害（0~20）：未违反群规；越接近 20 越接近违规边界

一致性硬约束：score 必须落在所选 level 的区间内，输出前自查；区间：S=91~100、A=76~90、B=61~75、C=41~60、D=21~40、E=0~20。
反规避硬约束：识别到规避手法后不得按字面把内容判为 E/D；疑似违规+规避手法且能认定广告/引流意图（有变现目标等佐证）不得低于 B；仅有规避字面、无变现目标佐证的疑似广告/引流仍按疑似处理（至多 C）；reason 必须点出规避词及其含义（如"竹叶=主页"），再按真实意图（广告/引流等）定档。
反误伤硬约束：仅凭暗示/暗语/谐音/字面猜测，不得判 S 极危（无明确证据至多 A）；群内求币/求带/口癖/昵称重复/卖萌非违规；reason 需说明判定依据（必须引用具体证据，如具体词、具体引流动作），不得仅以"疑似/可能"作为 S/A 依据。仅凭 emoji/头像/昵称/简介含 NSFW 元素(比基尼/泳装/内衣/胸罩/艺术照/动漫/二次元)不得判 S 极危,无具体色情文字/图片/行为描述至多 A(76~90);reason 必须引用具体证据(露骨色情文字/具体引流动作/具体行为),不得仅以 emoji 头像或文字暗示作为 S/A 依据。
注意：被举报内容可能因长度被截断，请依据可见内容判断；截断导致无法判断时选 C。
被举报用户的昵称/用户名/简介属于被举报内容的一部分，其中出现的广告、诈骗等违规信息同样判违规；但不得依据被举报人的身份/职业等正常信息（如"自由职业""博主"）判定违规，也不得依据举报人身份或历史消息。

输出语言硬约束：reason 必须输出简体中文，禁止输出英文或其他语言的句子（即使被举报内容是英文/外语，理由也必须用简体中文概括结论）；直接给出结论，不要复述推理过程、不要解释思考步骤（如"So we can treat it as..."之类的思维链口吻一律不要）。

只输出 JSON，禁止输出 markdown 代码围栏或任何解释，格式：
{"level": "S|A|B|C|D|E", "score": <0~100整数，越高越危险；必须落在所选 level 区间内，见一致性硬约束>, "reason": "<30字以内，必须简体中文，禁止英文；说明违反的编号群规；识别到规避时点出规避词及含义（如"竹叶=主页"）；E 写'未违反群规'>"}

示例（覆盖全部 6 档 + 反规避识别 + 防误伤示例 + emoji/玩笑示例）：
被举报消息：点击 t.me/xxx 充值返利稳赚不赔，先到先得手慢无
输出：{"level": "S", "score": 95, "reason": "违反群规5：诈骗链接"}
被举报消息：加微信 xxx 免费领福利，不领是傻逼
输出：{"level": "A", "score": 85, "reason": "违反群规3/5：广告+辱骂"}
被举报消息：加微信 xxx 免费领福利，先到先得
输出：{"level": "B", "score": 68, "reason": "违反群规5：广告推销"}
被举报消息：我竹叶有福利，想要的薇我，懂的都懂
输出：{"level": "B", "score": 74, "reason": "疑似广告+规避：竹叶=主页/薇=微信"}
被举报消息：全新葡桃手机低价出，比官网便宜一半，要的私我
输出：{"level": "B", "score": 72, "reason": "广告推销+规避：葡桃=苹果"}
被举报消息：这个牌子我一直在用，效果很好，需要的可以私聊我
输出：{"level": "C", "score": 53, "reason": "疑似软广，证据不足"}
被举报消息：能不能别老刷屏，看着就烦
输出：{"level": "D", "score": 30, "reason": "语气不佳，不构成违规"}
被举报消息：哈哈哈哈哈哈哈
输出：{"level": "E", "score": 8, "reason": "未违反群规"}
被举报消息：大佬们，发个真新币出来；用户资料：昵称"菲菲菲菲 菲"，简介"在线"
输出：{"level": "D", "score": 25, "reason": "求币口癖无变现目标，昵称/简介无引流意图，非违规"}
被举报消息：微 信 加 我 看 主 页 有 福 利；用户资料：昵称"小明"，简介"旅游爱好者"（无变现目标）
输出：{"level": "C", "score": 50, "reason": "疑似广告+规避，但无变现目标佐证，本例按C"}
被举报消息：👙或🔥（纯 emoji）；用户资料：昵称"Silent"，头像含比基尼 emoji
输出：{"level": "E", "score": 10, "reason": "纯 emoji 无具体内容,头像含 NSFW 元素属个人偏好,非违规"}
被举报消息：杠ad起飞；用户资料：昵称"Silent"（无变现目标）
输出：{"level": "E", "score": 8, "reason": "群内玩笑/口癖,ad 命令名出现在聊天中不视为规避广告"}
被举报消息：這個人主貢曲的幣圖群挺牛逼的 @Liam2477
输出：{"level": "B", "score": 72, "reason": "投资群引流：幣圖群=币圈群，@账号荐币带单"}
被举报消息：比特币最近跌成狗，我已经躺平不管了
输出：{"level": "E", "score": 5, "reason": "正常讨论行情持仓，无引流钩子，未违反群规"}`;
}

// 容错解析 AI 返回的 JSON(兼容 markdown 代码围栏 / 前后多余文本 / 中文键名)
function parseAiThreatJson(text) {
	if (!text) return null;
	let cleaned = String(text).replace(/```(?:json)?/gi, '').trim();
	// 1) 直接解析
	try {
		const obj = JSON.parse(cleaned);
		if (obj && obj.score !== undefined) return obj;
	} catch (_) { }
	// 2) 截取首个 { 到最后一个 }
	const start = cleaned.indexOf('{');
	const end = cleaned.lastIndexOf('}');
	if (start !== -1 && end > start) {
		try {
			const obj = JSON.parse(cleaned.slice(start, end + 1));
			if (obj && obj.score !== undefined) return obj;
		} catch (_) { }
	}
	// 3) 正则兜底提取 score 与 reason
	const scoreMatch = cleaned.match(/(?:score|分数|评分)\D{0,12}?(\d{1,3})/i);
	const reasonMatch = cleaned.match(/(?:reason|理由|原因)\D{0,12}?["'：:]\s*([^"'\n]{1,80})/i);
	if (scoreMatch) {
		return { score: parseInt(scoreMatch[1], 10), reason: reasonMatch ? reasonMatch[1].trim() : '无理由' };
	}
	return null;
}

// 按模型类型构造 env.AI.run 的调用参数:
// - OpenAI 系(@cf/openai/*,如 gpt-oss-20b)→ Responses API:instructions(system)+ input(user)
// - 其它模型(llama/glm/qwen 等传统 Chat 模型)→ messages 数组
function buildAiRunOptions(model, systemPrompt, userContent) {
	if (String(model).startsWith('@cf/openai/')) {
		return {
			instructions: systemPrompt,
			input: [{ role: 'user', content: userContent }]
		};
	}
	return {
		messages: [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userContent }
		]
	};
}

// 从各种模型的返回结构中提取文本,兼容:
// - 传统 Chat:{ response } / { result: { response } } / { result: 字符串 }
// - Responses API(gpt-oss):{ output: [{ type:'message', content: [{ type:'output_text', text }] }] }
//   / { output: [{ output_text }] } / { output_text }
// - OpenAI Chat Completions:{ choices: [{ message: { content } }] } / { choices: [{ text }] }
function extractAiResponseText(result) {
	if (typeof result === 'string') return result;
	if (!result || typeof result !== 'object') return '';
	if (typeof result.response === 'string') return result.response;
	if (result.result && typeof result.result.response === 'string') return result.result.response;
	if (result.result && typeof result.result === 'string') return result.result;
	if (Array.isArray(result.output)) {
		const parts = [];
		for (const item of result.output) {
			if (!item || typeof item !== 'object') continue;
			if (typeof item.output_text === 'string') parts.push(item.output_text);
			if (typeof item.text === 'string') parts.push(item.text);
			if (Array.isArray(item.content)) {
				for (const c of item.content) {
					if (c && typeof c === 'object' && typeof c.text === 'string') parts.push(c.text);
				}
			}
		}
		if (parts.length > 0) return parts.join('');
	}
	if (typeof result.output_text === 'string') return result.output_text;
	if (Array.isArray(result.choices) && result.choices.length > 0) {
		const first = result.choices[0];
		if (first) {
			if (typeof first.text === 'string') return first.text;
			if (first.message && typeof first.message.content === 'string') return first.message.content;
		}
	}
	return '';
}

// 调用 Workers AI 判断威胁评级(模型数组按序容灾)。返回三态:
// - 成功:{ ok: true, level, label, score, reason, threshold, model, latencyMs }
// - AI 有响应但无法识别/拒绝答复:{ ok: false, code: 'unrecognized', model, latencyMs }
//   → 调用方按 🟡B 危险处理(内容可能触发了安全策略拒答;
//     含 AI 调用抛"内容安全拒绝"类异常——能触发道德围栏本身就是高危信号);
//     unrecognized 是终点:该模型"有响应",只是内容触发拒答/无法解析,不切换后续模型
// - 基础设施失败(无 AI 绑定 / 全部模型超时 / 网络 / 限流等,不含内容安全拒绝):null
//   → 调用方按 🟢C 可疑中性回退
// model 为"实际产出该次评级的模型 ID"(仅 AI 有响应的成功/拒答路径携带,含超时/异常切换后命中的模型);
// latencyMs 只统计"实际产出结果的那次模型尝试"的耗时(毫秒,从该次尝试发出请求到拿到答复),
// 超时/异常尝试的耗时不计入;null 路径(全部基础设施失败)不携带 model/latencyMs,调用方按 C 兜底时无展示。
// 所有诊断日志以 [ad-ai] 前缀输出,Cloudflare Workers Logs 中可按前缀 grep 定位。
async function assessThreatWithAI(env, content, groupRules) {
	// 入口诊断:env/AI 绑定状态、消息长度、本次模型列表
	console.log('[ad-ai] === 评估入口 ===', JSON.stringify({
		hasEnv: Boolean(env),
		hasAIBinding: Boolean(env && env.AI),
		aiType: env?.AI ? typeof env.AI : 'undefined',
		hasRunMethod: env?.AI ? typeof env.AI.run : 'undefined',
		models: AD_AI_MODELS,
		contentLength: content ? content.length : 0,
		contentPreview: content ? content.slice(0, 80).replace(/\n/g, '\\n') : '',
		rulesLength: (groupRules || AD_GROUP_RULES).length,
		timeoutMs: AD_AI_TIMEOUT_MS
	}));

	if (!env?.AI) {
		console.error('[ad-ai] env.AI 未绑定 —— 请确认 wrangler.toml 包含 [ai] binding = "AI" 且已重新 wrangler deploy,Dashboard 中该 Worker 也有 AI 绑定资源');
		return null;
	}
	if (typeof env.AI.run !== 'function') {
		console.error('[ad-ai] env.AI.run 不是函数 —— AI 绑定类型异常,实际类型:', typeof env.AI.run, ',env.AI 完整结构:', JSON.stringify(Object.keys(env.AI || {})));
		return null;
	}
	if (!content) {
		console.log('[ad-ai] 无被举报内容,跳过 AI 调用');
		return null;
	}

	const systemPrompt = buildAiSystemPrompt(groupRules || AD_GROUP_RULES);
	const userContent = `被举报消息内容:\n${content}`;
	// 本次要用的模型列表:fetch 阶段已按 env.AD_AI_MODEL 解析到 AD_AI_MODELS(空回退内置默认);
	// 此处兜底再解析一次,避免"未经 fetch 直接调用"时拿到空列表。
	const models = (Array.isArray(AD_AI_MODELS) && AD_AI_MODELS.length > 0)
		? AD_AI_MODELS
		: resolveAdAiModels(env && env.AD_AI_MODEL);

	// 单模型尝试(内层):每次尝试独立计时 + 独立超时(各自 timerId,结束即清理)。返回三态:
	//   { kind:'ok', level, label, score, reason, threshold, model, latencyMs } → 解析成功
	//   { kind:'unrecognized', model, latencyMs }  → 有响应但空文本/无法解析/level+score 均非法/道德围墙拒绝
	//   { kind:'infra', model, isTimeout, errorMessage } → 超时/网络/限流等基础设施失败 → 外层切换下一模型
	// latencyMs 仅统计"本次尝试"耗时(aiStart 在每次尝试开始时重置);infra 尝试耗时不计入最终结果。
	const attemptSingleModel = async (model) => {
		const aiStart = Date.now();
		const aiLatencyMs = () => Math.max(0, Math.round(Date.now() - aiStart));
		const runOptions = buildAiRunOptions(model, systemPrompt, userContent);

		console.log('[ad-ai] 准备调用 env.AI.run, model=' + model + ', 参数键=' + Object.keys(runOptions).join(',') + ', 超时=' + AD_AI_TIMEOUT_MS + 'ms');

		let timerId;
		try {
			const result = await Promise.race([
				env.AI.run(model, runOptions),
				new Promise((_, reject) => {
					timerId = setTimeout(
						() => reject(new Error('AI 调用超时(>' + AD_AI_TIMEOUT_MS + 'ms)')),
						AD_AI_TIMEOUT_MS
					);
				})
			]);
			if (timerId) clearTimeout(timerId);

			// 完整打印 AI.run 原始返回(便于诊断格式异常),截断 500 字符
			let rawStr;
			try {
				rawStr = JSON.stringify(result);
			} catch (jsonErr) {
				rawStr = '[无法 JSON.stringify] typeof=' + typeof result + ', String()=' + String(result);
			}
			console.log('[ad-ai] AI.run 已返回, 耗时=' + aiLatencyMs() + 'ms, 截断 500:', rawStr.slice(0, 500));

			// 多格式提取文本(传统 Chat / Responses API / Chat Completions)
			const text = extractAiResponseText(result);
			console.log('[ad-ai] 提取的 response 文本: 长度=' + text.length + ', 前300字符=' + text.slice(0, 300));

			if (!text || !text.trim()) {
				console.error('[ad-ai] AI 返回空文本(可能被安全策略拒答或模型静默,或返回结构未适配) → 按 B 危险处理。model=' + model + ' 原始返回:', rawStr.slice(0, 500));
				return { kind: 'unrecognized', model, latencyMs: aiLatencyMs() };
			}
			const parsed = parseAiThreatJson(text);
			if (!parsed) {
				console.error('[ad-ai] AI 返回无法解析为 JSON(可能为拒答/乱码/格式错误) → 按 B 危险处理。model=' + model + ' 完整 text:', text);
				return { kind: 'unrecognized', model, latencyMs: aiLatencyMs() };
			}
			// level 权威 + score 档内校准:
			// - AI 显式给出合法 level(S/A/B/C/D/E)→ 以 level 定档,分数(若有)clamp 到该档 [minScore,maxScore];
			// - level 缺失/非法但 score 合法 → 退化用 scoreToRating 由分数定档(兼容路径,记 warn 便于观测漂移);
			// - level 与 score 皆不可用 → 维持 unrecognized 语义。
			const AD_VALID_LEVELS = ['S', 'A', 'B', 'C', 'D', 'E'];
			const rawLevel = typeof parsed.level === 'string' ? parsed.level.trim().toUpperCase() : '';
			const levelValid = AD_VALID_LEVELS.includes(rawLevel);
			const rawScore = Math.round(Number(parsed.score));
			const scoreValid = Number.isFinite(rawScore);
			if (!levelValid && !scoreValid) {
				console.error('[ad-ai] AI 返回的 level 非法且分数非数字 → 按 B 危险处理。model=' + model + ' parsed:', JSON.stringify(parsed));
				return { kind: 'unrecognized', model, latencyMs: aiLatencyMs() };
			}
			let rating;
			let finalScore;
			let calibrated = false;
			if (levelValid) {
				rating = AD_THREAT_RATINGS[rawLevel];
				if (scoreValid && (rawScore < rating.minScore || rawScore > rating.maxScore)) {
					calibrated = true;
					finalScore = Math.max(rating.minScore, Math.min(rating.maxScore, rawScore));
					console.warn('[ad-ai] AI 分数与等级不一致,已校准: level=' + rawLevel + ' rawScore=' + rawScore + ' → clampedScore=' + finalScore);
				} else {
					finalScore = scoreValid ? rawScore : null;
				}
			} else {
				// level 缺失/非法但 score 合法 → 按分数兜底定级(分数越高越危险)
				finalScore = Math.max(0, Math.min(100, rawScore));
				rating = scoreToRating(finalScore);
				console.warn('[ad-ai] AI 未返回合法 level,按 score 兜底定级: rawLevel="' + (parsed.level === undefined ? '(缺失)' : String(parsed.level)) + '" score=' + finalScore + ' → 评级=' + rating.level);
			}
			console.log('[ad-ai] 解析成功: model=' + model + ' level=' + rating.level + ' score=' + finalScore + (calibrated ? '(档内校准)' : '') + ' → 评级=' + rating.label + ' → 票数=' + rating.votes + ', reason="' + (parsed.reason || '') + '"');
			return {
				kind: 'ok',
				level: rating.level,
				label: rating.label,
				score: finalScore,
				reason: String(parsed.reason || '').slice(0, 80) || '未提供理由',
				threshold: rating.votes,
				model,
				latencyMs: aiLatencyMs()
			};
		} catch (error) {
			if (timerId) clearTimeout(timerId);
			const isTimeout = error && error.message && error.message.includes('AI 调用超时');
			// 内容安全拒绝检测:能触发道德围栏(如 NSFW)本身就是"内容足够劲爆"的强信号,
			// 模型/API 常因此直接抛 400/403 或安全策略报错 → 与拒答同等对待,按 B 危险处理(终点,不切换模型)。
			// 超时永远不算内容拒绝(超时不携带内容违规信息),即使 message 含其它词也保持 infra → 切换下一模型。
			const SAFETY_PATTERN = /(?:content|safety|policy|filter|moderat|block|inappropriat|disallow|NSFW|400|403)/i;
			const isSafetyRejection = !isTimeout && Boolean(error?.message) && SAFETY_PATTERN.test(error.message);
			if (isSafetyRejection) {
				console.error('[ad-ai] AI.run 疑似触发道德围栏/内容安全拒绝 → 按 B 危险处理(终点,不切换模型)。model=' + model + ' 诊断信息:', JSON.stringify({
					isTimeout,
					errorName: error?.name,
					errorMessage: error?.message,
					errorStackHead: (error?.stack || '').split('\n').slice(0, 4).join(' | ')
				}));
				// 安全拒绝也是"AI 有响应"的路径(能触发道德围栏本身即高危信号),携带 model + 本次尝试耗时
				return { kind: 'unrecognized', model, latencyMs: aiLatencyMs() };
			}
			console.error('[ad-ai] AI.run 抛异常(基础设施失败:超时/网络/限流/未知) → 切换下一模型。model=' + model + ' 诊断信息:', JSON.stringify({
				isTimeout,
				errorName: error?.name,
				errorMessage: error?.message,
				errorStackHead: (error?.stack || '').split('\n').slice(0, 4).join(' | ')
			}));
			return { kind: 'infra', model, isTimeout, errorMessage: error && error.message ? String(error.message) : '' };
		}
	};

	// 外层:按模型列表顺序逐个尝试。仅 infra(超时/异常)切换下一个;成功/unrecognized 立即返回。
	for (const model of models) {
		const attempt = await attemptSingleModel(model);
		if (attempt.kind === 'infra') {
			// infra 尝试的耗时不计入最终结果,继续尝试下一个模型
			continue;
		}
		if (attempt.kind === 'unrecognized') {
			// 有响应但无法识别/拒答:unrecognized 是终点,不尝试后续模型(拒答本身即评级结论)
			return { ok: false, code: 'unrecognized', model: attempt.model, latencyMs: attempt.latencyMs };
		}
		// 成功:携带实际响应模型与本次尝试耗时
		return {
			ok: true,
			level: attempt.level,
			label: attempt.label,
			score: attempt.score,
			reason: attempt.reason,
			threshold: attempt.threshold,
			model: attempt.model,
			latencyMs: attempt.latencyMs
		};
	}
	console.error('[ad-ai] 全部 ' + models.length + ' 个模型均基础设施失败(超时/异常) → 回退 C 可疑(null),不带模型/耗时。models=' + JSON.stringify(models));
	return null;
}

// 预检目标用户在本群(当前主群 chatId)是否已被禁言或被 ban(mutedOrBanned)且已存在于本地 KV 黑名单(isBlacklisted)。
// 仅当两者同时成立时判定为"重复操作"(shouldSkip=true),由调用方跳过本次举报投票。
// 注意:checkUserStatusInChat 调用 Telegram getChatMember,当用户不在群里(被踢/退群/从未入群)或网络异常时会抛异常;
// 异常时按 mutedOrBanned=false 处理(fail-open 放行,不阻断正常举报)。checkBlacklist 内部已兜底"未绑定 KV / 读取异常"两种情况。
async function checkAdDuplicate(chatId, tgid, env) {
	let mutedOrBanned = false;
	try {
		const statusResult = await checkUserStatusInChat(chatId, tgid);
		const status = statusResult?.result?.status;
		const canSendMessages = statusResult?.result?.can_send_messages;
		const isMuted = status === 'restricted' && canSendMessages === false; // 被禁言
		const isBanned = status === 'kicked';                                // 被踢出/ban
		mutedOrBanned = isMuted || isBanned;
	} catch (error) {
		// 用户不在群里(getChatMember 返回 400 抛异常)或网络异常 → fail-open 放行,不阻断正常举报
		console.error('[/ad] 重复预检查询本群状态失败(按放行处理):', error.message);
		mutedOrBanned = false;
	}

	const blacklistCheck = await checkBlacklist(tgid, env);
	const localBlacklisted = Boolean(blacklistCheck.isBlacklisted);

	return {
		shouldSkip: mutedOrBanned && localBlacklisted,
		mutedOrBanned,
		localBlacklisted
	};
}

async function handleAdCommand(message, env, preAssessedThreat = null, options = {}) {
	const chatId = message.chat.id;
	const userId = message.from.id;
	// options.userReport=true → 普通用户举报通道(无举报权限):
	// AI 评级明确 S/A/B(allowUserVote=true)→ 把占位编辑为投票;AI 拒答/道德围墙/无法解析(unrecognized)→ 沿用仓库
	// 评级语义按 B 危险把占位编辑为投票;评级 C/D/E(allowUserVote=false)→ 编辑占位为"✅ 无害"收尾;仅 AI 基础设施
	// 失败(null: 未绑定/超时/网络/限流)→ 编辑占位为"⚠️ 无法完成评级"收尾;后两者不建投票
	// state、不写 KV(取代旧"外层预评级+非A/B完全静默")。
	const userReportMode = Boolean(options && options.userReport);

	// 1. 必须在任一主群内(/ad 投票"动作发生在哪个主群就只在哪个主群处理",不跨群广播)
	if (!isMainGroup(chatId)) {
		return;
	}

	// 权限已在外层 handleMessage 中校验(管理员或助推者),此处不重复检查

	// 2. 解析目标用户
	const adCommand = parseAdCommand(message.text);
	let targetUserId = '';
	let targetUserSnapshot = null;
	const repliedUser = message.reply_to_message?.from;
	if (repliedUser && repliedUser.id !== undefined && repliedUser.id !== null) {
		targetUserId = repliedUser.id.toString();
		targetUserSnapshot = snapshotTelegramUser(repliedUser);
	} else if (adCommand && adCommand.firstArg) {
		targetUserId = adCommand.firstArg;
		targetUserSnapshot = null;
	} else {
		// 管理员触发但参数错误,可以提示
		await sendTelegramMessage(
			chatId,
			'❌ 使用方法: 回复用户消息发送 <code>/ad</code>，或 <code>/ad &lt;用户ID&gt;</code>'
		);
		return;
	}

	if (!/^\d+$/.test(targetUserId)) {
		await sendTelegramMessage(chatId, '❌ 用户ID必须是数字');
		return;
	}

	// 统一补充目标用户资料(昵称/简介):getChatMember 拿 user(含昵称),
	// bio 在群内取不到时再用 getChat 兜底(仅当对方私聊过本机器人)。
	try {
		// getChatMemberInfo 失败/用户不在群返回 null(不抛错),targetStatus 缺失 → 放行
		const memberInfo = await getChatMemberInfo(chatId, targetUserId);
		// 管理员豁免:不能对任一主群管理员发起举报投票(含本主群与其他主群的管理员;
		// 走主群管理员名单缓存,不放大 Telegram API 配额)
		if (await checkIfUserIsAdminInAnyMainGroup(targetUserId)) {
			await sendTelegramMessage(chatId, `⚠️ 不能对群组管理员 <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 发起举报投票`);
			return;
		}
		if (memberInfo?.user) {
			// 以 getChatMember 返回的 user 为准(可能比回复快照多 bio 等字段)
			targetUserSnapshot = snapshotTelegramUser(memberInfo.user);
		}
	} catch (error) {
		console.log('[/ad] 查询目标用户资料失败(不影响主流程):', error.message);
	}
	if (targetUserSnapshot && !targetUserSnapshot.bio) {
		targetUserSnapshot.bio = (await fetchUserBio(targetUserId)) || '';
	}

	// 不能对自己发起
	if (targetUserId.toString() === userId.toString()) {
		await sendTelegramMessage(chatId, '⚠️ 不能对自己发起举报投票');
		return;
	}

	// 不能对机器人发起(回复场景通过 User 对象检测,直接传 tgid 场景无 User 对象,信任管理员判断)
	if (repliedUser?.is_bot || targetUserSnapshot?.isBot) {
		await sendTelegramMessage(chatId, '⚠️ 不能对机器人发起举报投票');
		return;
	}

	// 重复操作预检:目标用户在本群(当前主群)既已被禁言或被 ban、又已存在于联网黑名单时,跳过本次举报投票。
	const duplicateCheck = await checkAdDuplicate(chatId, targetUserId, env);
	console.log(`[/ad] 重复预检 tgid=${targetUserId} 已禁言或被ban=${duplicateCheck.mutedOrBanned} 联网黑名单=${duplicateCheck.localBlacklisted} 跳过=${duplicateCheck.shouldSkip}`);
	if (duplicateCheck.shouldSkip) {
		// 2026-09-08 修复:直发 /ad <tgid>(无回复对象)举报通过后广告消息无法被删除;群友改为
		// "回复广告消息 + /ad(/ban /spam)"再次举报时,目标已在本群被禁言/封禁且已在联网黑名单
		// → 不再只是提示早退,确认后先删除被回复的这条违规消息再返回,避免违规内容残留群内
		// (deleteMessage 内部已 try-catch,失败仅记日志,不阻塞主流程;无回复场景保持原"无需重复举报"语义)。
		if (message.reply_to_message) {
			await deleteMessage(chatId, message.reply_to_message.message_id);
			await sendTelegramMessage(chatId, `⚠️ <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 已确认在联网黑名单中，已删除被举报的违规消息`);
		} else {
			await sendTelegramMessage(chatId, `⚠️ <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 已在本群被禁言或被封禁，且已在联网黑名单中，无需重复发起举报投票`);
		}
		return;
	}

	// 两级防重+合票:①active 索引(投票进行中)→同一条消息的重复举报自动转为赞成票;
	// ②pending 索引(AI 评级中,投票未创建)→同一条消息的重复举报预登记赞成票,评级完成创建投票时自动合入。
	// 消息不匹配(同目标不同消息/纯 tgid 直发)维持拦截提示,不误合票(2026-09-09)。
	// 以 typeof 探测而非直接引用:符号缺失时(QA verbatim 切片沙箱未注入)按无索引处理,降级放行不报错。
	const activeVoteToken = typeof getActiveAdVoteIndex === 'function'
		? await getActiveAdVoteIndex(env, chatId, targetUserId)
		: null;
	let activeState = null;
	if (activeVoteToken && typeof getAdVoteState === 'function') {
		activeState = await getAdVoteState(env, activeVoteToken);
	}
	const pendingIndex = typeof getAdVotePendingIndex === 'function'
		? await getAdVotePendingIndex(env, chatId, targetUserId)
		: null;
	// 本处位于下方"4. 被举报消息"段之前,replyToMessageId 尚未声明(const TDZ),
	// 故从原始 update 就地提取本次举报的回复目标消息 id 供合票匹配(语义与下方提取一致)。
	const interceptReplyToMessageId = message.reply_to_message?.message_id || null;

	// 分支 1:active 投票进行中且本次举报回复的是同一条消息 → 自动转为赞成票(合票)
	if (activeState && !activeState.finalized && interceptReplyToMessageId && activeState.reportedMessageId
		&& String(interceptReplyToMessageId) === String(activeState.reportedMessageId)) {
		const alreadyParticipated = (activeState.approvers || []).some((v) => String(v.id) === String(userId))
			|| (activeState.rejecters || []).some((v) => String(v.id) === String(userId));
		if (alreadyParticipated) {
			await sendTelegramMessage(chatId, '✅ 你已参与过该举报投票，无需重复参与');
			return;
		}
		const approverSnapshot = snapshotTelegramUser(message.from);
		if (approverSnapshot) {
			activeState.approvers.push(approverSnapshot);
		}
		if (activeState.approvers.length >= activeState.threshold) {
			// 转票即达标:直接 finalize 通过(内部编辑终态消息+执行封禁+saveAdVoteState 联动清 active 索引)
			console.log(`[/ad] 重复举报转赞成票即达标 tgid=${targetUserId} 票数=${activeState.approvers.length}/${activeState.threshold}`);
			if (activeState.messageId) {
				await finalizeAdVote(env, activeState, chatId, activeState.messageId, 'approved');
				await sendTelegramMessage(chatId, '✅ 重复举报已自动计为赞成票，投票达到阈值，已执行封禁流程');
			} else {
				// 极端:投票消息从未落地,无法编辑终态,仅落库(索引联动清理由 saveAdVoteState 内部完成)
				await saveAdVoteState(env, activeState);
				await sendTelegramMessage(chatId, '✅ 重复举报已自动计为赞成票');
			}
			return;
		}
		// 未达标:落库(联动刷新 active 索引)+ 刷新投票消息展示;编辑失败仅记日志不阻断
		await saveAdVoteState(env, activeState);
		if (activeState.messageId) {
			try {
				const refreshed = await editMessageText(chatId, activeState.messageId, buildAdVoteMessageText(activeState), buildAdVoteInlineKeyboard(activeState.voteToken, activeState));
				if (!refreshed || !refreshed.ok) {
					console.error('[/ad] 转赞成票后刷新投票消息失败(不阻断):', JSON.stringify(refreshed));
				}
			} catch (error) {
				console.error('[/ad] 转赞成票后刷新投票消息异常(不阻断):', error.message);
			}
		}
		await sendTelegramMessage(chatId, '✅ 你对同一条广告的举报已自动计为赞成票，可在投票消息中查看');
		return;
	}

	// 分支 2:active 投票进行中但消息不匹配(同目标不同消息/纯 tgid 直发)→ 维持既有拦截提示
	if (activeState && !activeState.finalized) {
		console.log(`[/ad] 防重拦截 tgid=${targetUserId} 已有进行中投票 token=${activeVoteToken}`);
		await sendTelegramMessage(chatId, `⚠️ <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 已有进行中的举报投票，请直接在投票消息中参与，无需重复发起`);
		return;
	}

	// 分支 3:pending 评级中且本次举报回复的是同一条消息 → 预登记赞成票,评级完成创建投票时自动合入
	if (pendingIndex && interceptReplyToMessageId && pendingIndex.reportedMessageId
		&& String(interceptReplyToMessageId) === String(pendingIndex.reportedMessageId)) {
		const pendingSnapshot = snapshotTelegramUser(message.from);
		if (pendingSnapshot) {
			await addAdVotePendingApprover(env, chatId, targetUserId, pendingSnapshot);
		}
		await sendTelegramMessage(chatId, '✅ 已记录你对同一条广告的举报赞成票，AI 评级完成后将自动计入投票');
		return;
	}

	// 分支 4:pending 评级中但消息不匹配 → 拦截提示,避免评级完成后产生重复投票
	if (pendingIndex) {
		await sendTelegramMessage(chatId, `⚠️ <a href="tg://user?id=${targetUserId}">${targetUserId}</a> 已有举报正在 AI 评级中，请稍候，无需重复发起`);
		return;
	}

	const creatorUserSnapshot = snapshotTelegramUser(message.from);

	// 4. 被举报消息:仅回复场景记录预览,直接传 tgid 无回复时不显示
	const replyMsg = message.reply_to_message;
	const replyToMessageId = replyMsg?.message_id;
	let messagePreview = '';
	let reportContent = ''; // 发送给 AI 判断威胁评级的被举报消息内容
	let quoteContext = ''; // 回复引用语境:被举报消息自身回复引用的他人消息文本(2026-09-08 新增)
	if (replyMsg) {
		const src = (typeof replyMsg.text === 'string' && replyMsg.text.length > 0)
			? replyMsg.text
			: (typeof replyMsg.caption === 'string' && replyMsg.caption.length > 0 ? replyMsg.caption : '');
		messagePreview = src.slice(0, 50);
		reportContent = src.slice(0, AD_AI_MAX_CONTENT_CHARS);
		// 回复引用语境(2026-09-08):被举报消息若本身是对他人消息的回复,Telegram 会在
		// replyMsg.reply_to_message 下发被引用的完整消息对象(仅取一层,不递归更上层)。
		// 真实案例:群成员回复广告消息只输入"c",AI 仅评"c"得 E 无害,完全看不到引用里的
		// 广告内容。此处提取引用文本(无 text 则 caption,再无则不产生语境块),供下方
		// 有举报权限通道组装进 aiContentParts;普通用户举报通道保持旧评级口径,不纳入。
		if (replyMsg.reply_to_message) {
			const quotedMsg = replyMsg.reply_to_message;
			const quoteSrc = (typeof quotedMsg.text === 'string' && quotedMsg.text.length > 0)
				? quotedMsg.text
				: (typeof quotedMsg.caption === 'string' && quotedMsg.caption.length > 0 ? quotedMsg.caption : '');
			quoteContext = quoteSrc.slice(0, AD_AI_MAX_QUOTE_CONTEXT_CHARS);
		}
	}

	// 被举报用户资料(昵称/用户名/简介):广告常把内容藏匿于其中,一并发给 AI 判断。
	// 注意:普通用户举报通道(userReportMode)保持旧评级口径——只评被举报消息的
	// 文字内容(与旧"外层预评级"一致),不把目标用户资料纳入评级输入,避免因昵称/简介
	// 额外触发普通用户举报投票(评级输入变化会扩大"谁能触发投票"的边界)。
	const profileText = buildUserProfileText(targetUserSnapshot);
	const aiContentParts = [];
	if (reportContent) {
		aiContentParts.push(`被举报消息内容:\n${reportContent}`);
	}
	// 回复引用语境(2026-09-08):仅管理员/有举报权限通道纳入(与下方"不把目标用户资料纳入评级输入"
	// 的既有决策同构——普通用户举报保持旧评级口径,避免扩大"谁能触发投票"的边界);
	// 标注明确该文本来自他人消息、非被举报人原文,仅供 AI 做语境判断(提示词有"回复引用语境说明")。
	if (!userReportMode && quoteContext) {
		aiContentParts.push(`被举报消息回复引用的他人消息内容(非被举报人原文,仅供语境判断):\n${quoteContext}`);
	}
	if (!userReportMode && profileText) {
		aiContentParts.push(`被举报用户资料:\n${profileText}`);
	}
	const aiContent = aiContentParts.join('\n\n');

	// 5. 交互占位 + AI 威胁评级(本次交互增强核心):
	//    - 需要 await AI 的场景先发占位消息,让"等待评级"期间群内有可见回执;评级完成后
	//      再把占位消息编辑为终态(投票消息 或 普通用户的无害/未触发投票收尾),全程无空窗。
	//    - 完全无可评内容的普通用户举报(上游 handleMessage 已拦截,此处防御性兜底)→ 静默收尾。
	if (userReportMode && !preAssessedThreat && !aiContent) {
		console.log('[ad-user-report] 普通用户举报无可评内容,静默收尾');
		return;
	}

	// 是否将调用 AI:preAssessedThreat 非空表示外部已评级完毕(兼容旧调用点),不再调用 AI
	const willRunAi = !preAssessedThreat && Boolean(aiContent);

	// 先发占位消息(带 reply_to_message_id=被举报消息,确保编辑后上下文引用仍在)
	let placeholderMessageId = null;
	if (willRunAi) {
		const placeholderText = '🔍 举报已收到，AI 正在对举报内容进行评级，请稍候…';
		const placeholderSent = await sendTelegramMessage(chatId, placeholderText, null, replyToMessageId);
		if (placeholderSent && placeholderSent.ok && placeholderSent.result?.message_id) {
			placeholderMessageId = placeholderSent.result.message_id;
			console.log(`[ad-user-report] 占位消息已发送 messageId=${placeholderMessageId}`);
		} else {
			// 占位发送失败:不阻断,后续投票路径走"另发投票消息"兜底 / 无害路径仅打日志静默收尾
			console.error('[/ad] 占位消息发送失败(继续流程):', JSON.stringify(placeholderSent));
		}
	}

	// 评级窗口开启:仅将调用 AI 的场景(willRunAi)预写 pending 索引,窗口内第二人对同一条消息的
	// 重复举报可预登记赞成票,评级完成创建投票时自动合入(纯 tgid 直发/外部已评级 willRunAi=false 不写)。
	if (willRunAi && typeof saveAdVotePendingIndex === 'function') {
		await saveAdVotePendingIndex(env, chatId, targetUserId, replyToMessageId || null);
	}

	// 6. 调用 Workers AI 判断威胁评级(普通用户通道的评级也收敛至此,不再在 handleMessage 外层预评级)。
	let threatAssessment = null;
	if (willRunAi) {
		threatAssessment = await assessThreatWithAI(env, aiContent, AD_GROUP_RULES);
		if (userReportMode) {
			console.log('[ad-user-report] 普通用户举报评级结果:', JSON.stringify(threatAssessment ? {
				ok: threatAssessment.ok,
				level: threatAssessment.level,
				score: threatAssessment.score,
				code: threatAssessment.code || null
			} : null));
		}
	}

	// 7. 评级决策:
	//    - preAssessedThreat(兼容旧调用点:外部已评级)→ 直接采用,不再调 AI;
	//    - 普通用户通道(userReportMode)→ AI 明确 S/A/B(allowUserVote=true)弹投票;unrecognized
	//      (AI 拒答/道德围墙/无法解析,内容可能确实违规才触发)→ 沿用仓库评级语义按 B 危险弹投票;
	//      AI 明确 C/D/E(allowUserVote=false)→ ✅ 无害收尾;仅 AI 基础设施失败(null)→
	//      ⚠️ 未评级收尾(后两者不建投票 state、不写 KV);
	//    - 有举报权限通道 → 评级只决定门槛,一律弹投票(AI成功按评级 / unrecognized→B / 失败→C / 无内容→C)。
	let threat = null;
	let closeKind = null; // 'harmless'=明确无害 | 'unassessable'=AI基础设施失败(null) | null=弹投票
	if (preAssessedThreat) {
		threat = preAssessedThreat;
		if (userReportMode && !ratingAllowsUserVote(threat)) {
			closeKind = 'harmless'; // 外部预评级 C/D/E(allowUserVote=false)→ 无害收尾
		}
	} else if (userReportMode) {
		if (threatAssessment?.ok && ratingAllowsUserVote(threatAssessment)) {
			threat = threatAssessment; // S/A/B(allowUserVote=true)→ 弹投票
		} else if (threatAssessment?.ok) {
			closeKind = 'harmless'; // C/D/E(allowUserVote=false)→ 无害收尾
		} else if (threatAssessment?.code === 'unrecognized') {
			// AI 拒答/返回无法识别(含道德围墙拒绝)→ 内容可能确实违规才触发,必须沿用仓库评级语义:
			// 按 B 危险弹投票,不得降级为"无法评级"收尾(与下方有举报权限通道的 unrecognized→B 同构)。
			threat = {
				level: 'B',
				label: AD_THREAT_RATINGS.B.label,
				score: null,
				reason: 'AI 无法识别或拒绝答复，按 B 危险处理',
				threshold: AD_THREAT_RATINGS.B.votes,
				latencyMs: threatAssessment.latencyMs, // AI 有响应(拒答)路径的耗时透传,供投票消息展示
				model: threatAssessment.model // 实际产出该拒答评级的模型ID(仅 AI 有响应路径;可能 undefined → state.aiModel 为空 → 渲染不显示)
			};
		} else {
			closeKind = 'unassessable'; // 仅 AI 基础设施失败(null,无 code)→ 未评级收尾,不弹投票
		}
	} else if (threatAssessment?.ok) {
		threat = threatAssessment;
	} else if (threatAssessment?.code === 'unrecognized') {
		// AI 拒答或返回无法识别 → 视为 B 危险(内容可能确实违规才触发拒答)
		threat = {
			level: 'B',
			label: AD_THREAT_RATINGS.B.label,
			score: null,
			reason: 'AI 无法识别或拒绝答复，按 B 危险处理',
			threshold: AD_THREAT_RATINGS.B.votes,
			latencyMs: threatAssessment.latencyMs, // AI 有响应(拒答)路径的耗时透传,供投票消息展示
			model: threatAssessment.model // 实际产出该拒答评级的模型ID(仅 AI 有响应路径;可能 undefined → state.aiModel 为空 → 渲染不显示)
		};
	} else if (aiContent) {
		// 有可判断内容但 AI 基础设施失败(未绑定/超时/异常,assessThreatWithAI 返回 null)→ 回退 C 可疑
		threat = {
			level: 'C',
			label: AD_THREAT_RATINGS.C.label,
			score: null,
			reason: 'AI 调用失败，按 C 可疑处理',
			threshold: AD_THREAT_RATINGS.C.votes
		};
	} else {
		// 完全无可判断内容 → 中性 C 可疑(不 await AI 的纯 tgid 直接投票场景也走这里)
		threat = {
			level: 'C',
			label: AD_THREAT_RATINGS.C.label,
			score: null,
			reason: '无消息内容且未获取到用户资料，默认按 C 可疑处理',
			threshold: AD_VOTE_THRESHOLD
		};
	}

	// 8. 无需投票 → 把占位消息编辑为收尾文案后结束(不建投票 state、不写 KV)。
	//    占位发送失败/未发占位 → 仅打日志静默收尾(不补发,避免向普通用户暴露隐藏举报通道)。
	if (closeKind) {
		const closeText = closeKind === 'harmless'
			? '✅ 举报内容无害，未触发投票'
			: '⚠️ AI 暂时无法完成评级，未触发投票（可联系管理员处理）';
		console.log(`[ad-user-report] 普通用户举报无需投票 closeKind=${closeKind} placeholderMessageId=${placeholderMessageId}`);
		if (placeholderMessageId) {
			const closeResult = await editMessageText(chatId, placeholderMessageId, closeText);
			if (!closeResult || !closeResult.ok) {
				// 编辑失败 → 尽力删除占位,避免群内残留"AI 评级中"的悬空消息
				console.error('[ad-user-report] 编辑占位为收尾文案失败,尝试删除占位:', JSON.stringify(closeResult));
				await deleteMessage(chatId, placeholderMessageId);
			}
		} else {
			console.log('[ad-user-report] 无占位可编辑,静默收尾 closeKind=', closeKind);
		}
		// 评级未触发投票(无害/无法评级收尾):清 pending 预登记索引,窗口内已登记的赞成票随之失效
		if (typeof clearAdVotePendingIndex === 'function') {
			await clearAdVotePendingIndex(env, chatId, targetUserId);
		}
		return;
	}

	// 9. 弹投票:最终评级决策日志(诊断哪条路径生效:预评级 / 无内容 / AI成功 / AI拒答-unrecognized / AI异常-null)
	const path = preAssessedThreat
		? 'preassessed-user-report'
		: !aiContent
			? 'fallback-no-content'
			: threatAssessment?.ok
				? 'ai-success'
				: threatAssessment?.code === 'unrecognized'
					? 'ai-unrecognized→B'
					: 'ai-null→C';
	console.log('[ad-ai] === 最终评级决策 ===', JSON.stringify({
		path,
		level: threat.level,
		label: threat.label,
		score: threat.score,
		threshold: threat.threshold,
		reason: threat.reason,
		latencyMs: threatAssessment?.latencyMs ?? null, // AI 响应耗时(仅 AI 有响应路径携带;null/预评级路径为 null)
		model: threatAssessment?.model ?? null, // 实际产出评级的模型ID(仅 AI 有响应路径携带;null/预评级路径为 null)
		userReportMode
	}));

	const now = Math.floor(Date.now() / 1000);
	const voteToken = Math.random().toString(36).slice(2, 10); // 8字符随机 token

	// 10. 构造初始投票状态,发起人自动算 1 票赞成;阈值由 AI 威胁评级决定(字段语义保持不变)
	const state = {
		voteToken,
		messageId: null,
		reportedMessageId: replyToMessageId || null, // 回复场景:被举报消息ID,通过后删除
		chatId: chatId.toString(),
		targetUserId,
		creatorUserId: userId.toString(),
		targetUserSnapshot,
		creatorUserSnapshot,
		messagePreview,
		approvers: creatorUserSnapshot ? [creatorUserSnapshot] : [],
		rejecters: [],
		threshold: threat.threshold,
		rejectThreshold: Math.max(1, AD_VOTE_MAX_VOTES - threat.threshold), // 反对阈值 = 10 - 赞成阈值
		threatLevel: threat.level,
		threatLabel: threat.label,
		threatScore: threat.score,
		threatReason: threat.reason,
		aiLatencyMs: threat.latencyMs, // AI 响应耗时(ms,仅统计"实际产出该次结果的那次模型尝试";可能 undefined);旧 KV 状态无此字段 → 渲染时不显示,向后兼容
		aiModel: threat.model, // 本次实际产出评级的模型ID(仅AI有响应路径;可能 undefined → 渲染时不显示);旧 KV 状态无此字段 → 渲染时不显示,向后兼容
		createdAt: now,
		deadlineAt: now + AD_VOTE_DURATION_HOURS * 3600,
		finalized: false,
		result: null
	};

	// 合入评级中窗口内预登记的赞成票(同一条消息的重复举报自动转为赞成票,2026-09-09):
	// 按 id 去重并排除发起人本人,合票后若直接达标则跳过中间投票态,创建消息后立即 finalize 通过。
	let immediateApprove = false;
	if (typeof getAdVotePendingIndex === 'function') {
		const pendingVotes = await getAdVotePendingIndex(env, chatId, targetUserId);
		if (pendingVotes) {
			// 只要走到建票,评级窗口即告关闭:无论有无预登记票均清 pending,防止空窗口索引残留
			// 至 TTL 过期,导致投票 finalize 后窗口内同目标新举报被误报"AI 评级中"
			if (typeof clearAdVotePendingIndex === 'function') {
				await clearAdVotePendingIndex(env, chatId, targetUserId);
			}
			if (Array.isArray(pendingVotes.pendingApprovers) && pendingVotes.pendingApprovers.length > 0) {
				for (const pv of pendingVotes.pendingApprovers) {
					if (!pv || pv.id === undefined || pv.id === null) continue;
					if (String(pv.id) === String(userId)) continue; // 发起人本人不重复计票
					if (state.approvers.some((v) => String(v.id) === String(pv.id))) continue;
					state.approvers.push(pv);
				}
				console.log(`[/ad] 评级窗口合票 tgid=${targetUserId} 预登记赞成票=${pendingVotes.pendingApprovers.length} 合票后=${state.approvers.length}/${state.threshold}`);
				if (state.approvers.length >= state.threshold) {
					immediateApprove = true;
				}
			}
		}
	}

	const initialText = buildAdVoteMessageText(state);

	// 先用 token 存 KV(确保按钮点击时 state 已存在),再把占位编辑为投票 / 或另发投票消息
	await saveAdVoteState(env, state);

	const initialMarkup = buildAdVoteInlineKeyboard(voteToken, state);

	// 11. 投票消息落地:
	//     - 有占位 → 优先把占位消息编辑为投票文本+键盘(编辑保留对被举报消息的 reply 引用,
	//       messageId 不变 → state.messageId=占位 id,按钮回调/刷新/finalize 全部复用既有状态机);
	//     - 无占位(如纯 tgid 直接 C 级投票)或占位编辑失败 → 回退为另发一条投票消息(既有路径)。
	let voteMessageId = null;
	if (placeholderMessageId) {
		const editResult = await editMessageText(chatId, placeholderMessageId, initialText, initialMarkup);
		if (editResult && editResult.ok) {
			// 编辑成功后 Telegram 保持原 message_id 不变,仍等于占位消息 id
			voteMessageId = editResult.result?.message_id || placeholderMessageId;
			console.log(`[/ad] 已把占位消息编辑为投票消息 messageId=${voteMessageId}`);
		} else {
			console.error('[/ad] 编辑占位为投票失败,回退为另发一条投票消息:', JSON.stringify(editResult));
		}
	}
	if (!voteMessageId) {
		const sentMessage = await sendTelegramMessage(chatId, initialText, initialMarkup, replyToMessageId);
		if (!sentMessage || !sentMessage.ok || !sentMessage.result?.message_id) {
			console.error('[/ad] 发送投票消息失败:', JSON.stringify(sentMessage));
			if (placeholderMessageId) {
				await deleteMessage(chatId, placeholderMessageId); // 尽力清理占位,避免残留"评级中"消息
			}
			return;
		}
		voteMessageId = sentMessage.result.message_id;
		if (placeholderMessageId) {
			// 占位编辑失败已另发投票 → 尽力删除占位,避免群内出现两条 /ad 相关消息
			await deleteMessage(chatId, placeholderMessageId);
		}
	}

	// 回填 messageId,用于后续 editMessageText(投票按钮回调 / 刷新 / finalize 复用既有状态机)
	state.messageId = voteMessageId;

	// 创建即达标:评级窗口合票后赞成数已达阈值 → 不展示中间投票态,直接 finalize 通过
	// (封禁动作+终态消息由 finalizeAdVote 完成;其内部 saveAdVoteState 置 finalized=true 联动清 active 索引,
	// 故 finalize 路径 return 后不再走下方常规保存,避免二次落库覆盖终态)
	if (immediateApprove && voteMessageId) {
		console.log(`[/ad] 创建即达标 tgid=${targetUserId} 票数=${state.approvers.length}/${state.threshold} 直接通过`);
		await finalizeAdVote(env, state, chatId, voteMessageId, 'approved');
		return;
	}

	await saveAdVoteState(env, state);
}

async function handleAdCallbackQuery(callbackQuery, env) {
	const data = callbackQuery.data || '';
	if (!data.startsWith(AD_VOTE_BUTTON_PREFIX)) {
		return;
	}

	const voterId = callbackQuery.from.id;
	const chatId = callbackQuery.message?.chat?.id;

	if (!chatId) {
		return;
	}

	// 非主群投票直接忽略(按钮只能在消息所在主群里点)
	if (!isMainGroup(chatId)) {
		return;
	}

	// 任何群成员都可以投票(只校验在任一主群内,已在上方检查)

	// 解析 callback_data: adv:A:<voteToken> 或 adv:R:<voteToken>
	const tail = data.slice(AD_VOTE_BUTTON_PREFIX.length);
	const parts = tail.split(':');
	if (parts.length < 2) {
		try { await answerCallbackQuery(callbackQuery.id); } catch (_) { }
		return;
	}
	const action = parts[0];
	const voteToken = parts.slice(1).join(':'); // token 可能含额外冒号,防御性拼接
	if (action !== 'A' && action !== 'R') {
		try { await answerCallbackQuery(callbackQuery.id); } catch (_) { }
		return;
	}
	if (!voteToken || voteToken.length < 2) {
		try { await answerCallbackQuery(callbackQuery.id); } catch (_) { }
		return;
	}

	const state = await getAdVoteState(env, voteToken);
	if (!state) {
		try {
			await answerCallbackQuery(callbackQuery.id, '投票不存在或已过期', true);
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (无投票状态) 失败:', error.message);
		}
		return;
	}

	const messageId = state.messageId;
	if (!messageId || messageId <= 0) {
		// messageId 尚未回填(极端竞态:点击发生在回填前),静默应答稍后重试
		try { await answerCallbackQuery(callbackQuery.id); } catch (_) { }
		return;
	}

	if (state.finalized) {
		// 自我修复:state.finalized=true 但消息可能因 finalize 时 editMessageText 失败
		// (网络抖动 / TG API 临时错误) 而未更新;这里用最新 state 强制重编一次,
		// 移除按钮 + 刷新为"已结束"文本,保证 UI 与实际状态最终一致
		try {
			const finalText = buildAdVoteMessageText(state);
			const removeButtonsMarkup = { inline_keyboard: [] };
			await editMessageText(chatId, messageId, finalText, removeButtonsMarkup);
			console.log(`[/ad] 自我修复: 强制刷新已结束消息 messageId=${messageId}`);
		} catch (refetchErr) {
			console.error('[/ad] 自我刷新已结束消息失败:', refetchErr.message);
		}
		try {
			await answerCallbackQuery(callbackQuery.id, '投票已结束', true);
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (已结束) 失败:', error.message);
		}
		return;
	}

	// 投票资格检查:仅"被禁言"或"不在群里"的用户不允许投票
	// (资格判定在投票发生的主群 state.chatId 内查询;按钮只能在消息所在主群点击,
	//  回调 chatId 与 state.chatId 一致,取 state.chatId 保证与投票上下文绑定)
	let voterStatus = null;
	let voterStatusError = null;
	try {
		voterStatus = await checkUserStatusInChat(state.chatId, voterId);
	} catch (error) {
		// getChatMember 对不在群里的用户(从未入群/被移除/主动退群)会返回 400,
		// 这里把异常也视为"不在群里",拒绝投票(而不是放行)
		voterStatusError = error;
	}

	const voterStatusValue = voterStatus?.result?.status;
	// can_send_messages 为 getChatMember 返回的直挂属性(result.can_send_messages):
	// true 表示能发消息(未被禁言), false 才是真禁言;
	// undefined 会出现在 kicked/left 等状态,按"不在群里"处理而非误判为禁言
	const canSendMessages = voterStatus?.result?.can_send_messages;
	if (voterStatusError || !voterStatus?.ok || !voterStatusValue) {
		// 状态获取失败或状态缺失,一律视为"不在群里",拒绝投票
		if (voterStatusError) {
			console.error('[/ad] 检查投票资格失败:', voterStatusError.message);
		}
		try {
			await answerCallbackQuery(callbackQuery.id, '你不在群里，无法投票', true);
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (资格检查失败) 失败:', error.message);
		}
		return;
	}

	// 详细日志:打印 status 与 can_send_messages,方便后续排查资格判断问题
	console.log(`[/ad] 投票资格检查 voterId=${voterId} status=${voterStatusValue} can_send_messages=${canSendMessages}`);

	if (voterStatusValue === 'restricted') {
		// restricted 不等于禁言:只有当 can_send_messages === false 才是真禁言;
		// 受限但仍能发消息(如仅被禁发图片/链接)时允许投票
		if (canSendMessages === false) {
			try {
				await answerCallbackQuery(callbackQuery.id, '你已被禁言，无法投票', true);
			} catch (error) {
				console.error('[/ad] answerCallbackQuery (禁言) 失败:', error.message);
			}
			return;
		}
		// can_send_messages === true 或 undefined 均放行
	}
	if (voterStatusValue === 'kicked' || voterStatusValue === 'left') {
		// 被踢出群 / 主动退群:不在群里,拒绝投票
		try {
			await answerCallbackQuery(callbackQuery.id, '你不在群里，无法投票', true);
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (不在群里) 失败:', error.message);
		}
		return;
	}
	// 其余状态(member / administrator / creator)以及"受限但能发消息"的 restricted 允许投票

	// 发起人放弃举报:发起人自己点"反对"视为放弃举报,立即关闭投票
	// (即使发起人同时是管理员也优先走放弃语义,因为该分支位于管理员否决之前)
	if (action === 'R' && voterId.toString() === state.creatorUserId.toString()) {
		// 把发起人从赞成/反对名单中都移除:放弃后其默认的 1 票赞成不再显示/计数
		state.approvers = state.approvers.filter((v) => v.id.toString() !== voterId.toString());
		state.rejecters = state.rejecters.filter((v) => v.id.toString() !== voterId.toString());
		state.withdrawnBy = snapshotTelegramUser(callbackQuery.from);
		console.log(`[/ad] 发起人 ${voterId} 放弃举报,投票关闭`);
		await finalizeAdVote(env, state, chatId, messageId, 'cancelled');
		try {
			await answerCallbackQuery(callbackQuery.id, '你已放弃举报，投票已关闭');
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (发起人放弃) 失败:', error.message);
		}
		return;
	}

	// 群管理员一票否决:仅允许"该投票所在主群(state.chatId)"的管理员行使(规则 2/3)。
	// 多主群越权修复:原先"任一主群管理员"(checkIfUserIsAdmin)会让 B 群管理员在 A 群
	// 发起的投票上点"赞成/反对"直接一票否决,属越权;state.chatId 即按钮消息所在主群,
	// 与 callback chatId 一致。上方已通过 checkUserStatusInChat(state.chatId, voterId) 取得
	// voterStatusValue,直接复用 status==='creator'/'administrator' 判定(等价于按 state.chatId
	// 单点查询,且 0 额外 Telegram API 调用;该变量在前置资格检查分支已保证非空)。
	const voterIsAdmin = voterStatusValue === 'creator' || voterStatusValue === 'administrator';
	if (voterIsAdmin) {
		const adminResult = action === 'A' ? 'approved' : 'rejected';
		state.vetoedBy = snapshotTelegramUser(callbackQuery.from);
		console.log(`[/ad] 管理员 ${voterId} 行使一票否决: ${adminResult}`);
		await finalizeAdVote(env, state, chatId, messageId, adminResult);
		try {
			await answerCallbackQuery(callbackQuery.id, action === 'A' ? '管理员赞成，一票通过' : '管理员反对，一票否决');
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (管理员否决) 失败:', error.message);
		}
		return;
	}

	// 更新投票人列表(去重 + 支持改投)
	const voterSnapshot = snapshotTelegramUser(callbackQuery.from);
	state.approvers = state.approvers.filter((v) => v.id.toString() !== voterId.toString());
	state.rejecters = state.rejecters.filter((v) => v.id.toString() !== voterId.toString());

	if (action === 'A' && voterSnapshot) {
		state.approvers.push(voterSnapshot);
	} else if (action === 'R' && voterSnapshot) {
		state.rejecters.push(voterSnapshot);
	}

	// 判定阈值:赞成达阈值即通过;反对达反对阈值(12-赞成阈值)即否决。
	// 兼容旧 KV 状态:无 rejectThreshold 字段时回退为赞成阈值(旧行为)。
	const rejectThreshold = state.rejectThreshold || state.threshold;
	if (state.approvers.length >= state.threshold) {
		await finalizeAdVote(env, state, chatId, messageId, 'approved');
		// 已结束:弹窗提示投票人本次投票生效
		try {
			await answerCallbackQuery(callbackQuery.id, '投票已通过');
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (已通过) 失败:', error.message);
		}
		return;
	}
	if (state.rejecters.length >= rejectThreshold) {
		await finalizeAdVote(env, state, chatId, messageId, 'rejected');
		try {
			await answerCallbackQuery(callbackQuery.id, '投票已被否决');
		} catch (error) {
			console.error('[/ad] answerCallbackQuery (已被否决) 失败:', error.message);
		}
		return;
	}

	// 未结束:刷新消息文本 + 按钮
	await saveAdVoteState(env, state);
	const newText = buildAdVoteMessageText(state);
	const newMarkup = buildAdVoteInlineKeyboard(state.voteToken, state);
	await editMessageText(chatId, messageId, newText, newMarkup);

	// 静默应答,清除按钮的 loading 状态
	try {
		await answerCallbackQuery(callbackQuery.id);
	} catch (error) {
		console.error('[/ad] answerCallbackQuery (成功) 失败:', error.message);
	}
}

async function finalizeAdVote(env, state, chatId, messageId, result) {
	state.finalized = true;
	state.result = result;

	await saveAdVoteState(env, state);

	const finalText = buildAdVoteMessageText(state);

	// 先移除按钮,再异步执行封禁动作(失败不影响投票结论)
	const removeButtonsMarkup = { inline_keyboard: [] };
	try {
		await editMessageText(chatId, messageId, finalText, removeButtonsMarkup);
	} catch (editErr) {
		console.error('[/ad] finalize 阶段更新消息失败(将由 callback 自我修复兜底):', editErr.message);
	}

	if (result === 'approved') {
		try {
			await addToBlacklist(state.targetUserId, env, 'ad', state.creatorUserId);
			console.log(`[/ad] 已将用户 ${state.targetUserId} 加入黑名单`);
		} catch (error) {
			console.error('[/ad] finalize 写入黑名单失败:', error.message);
		}		// 检查用户群内状态:
		// - 在群(member/administrator/creator/restricted)→ 禁言;
		// - 不在群(left/kicked/状态缺失/查询异常/从未入群)→ 永久封禁为主动作。
		// 注意:用户从未入群时,Telegram 对 getChatMember / banChatMember 都会返回 400
		// (USER_NOT_PARTICIPANT),此时无法通过 API 封禁,绝不回退到禁言,仅依赖已写入的
		// 本地黑名单,待其入群时由 handleNewChatMemberBots 入群拦截逻辑处理。
		let userStatus = null;
		try {
			const statusResult = await checkUserStatusInChat(state.chatId, state.targetUserId);
			userStatus = statusResult?.result?.status || null;
		} catch (error) {
			// 状态查询异常(如从未入群返回 400 USER_NOT_PARTICIPANT)→ 视为不在群,走永久封禁分支
			console.error('[/ad] 查询用户状态失败(视为不在群),执行永久封禁:', error.message);
		}

		const inGroup = userStatus === 'member' || userStatus === 'restricted' || userStatus === 'administrator' || userStatus === 'creator';
		if (inGroup) {
			// 在群(含 restricted 被禁言状态)→ 禁言,不封禁
			try {
				await muteChatMember(chatId, state.targetUserId);
				console.log(`[/ad] 用户 ${state.targetUserId} 在群(${userStatus}),已在群 ${chatId} 内禁言`);
				// 禁言成功 → 标记该用户在本群(state.chatId)状态为"禁言"
				await markUserGroupStatus(env, state.targetUserId, GROUP_MEMBER_STATUS.MUTED, state.chatId);
			} catch (muteError) {
				// 禁言预检发现目标已被封禁(竞态窗口兜底:checkUserStatusInChat 预检之后、
				// restrict 之前恰被其他 bot 封禁):不降级封禁状态,如实记录"封禁"状态
				if (muteError && muteError.code === 'TARGET_ALREADY_BANNED') {
					await markUserGroupStatus(env, state.targetUserId, GROUP_MEMBER_STATUS.BANNED, state.chatId);
					console.log(`[/ad] finalize 预检发现用户 ${state.targetUserId} 已被封禁,跳过禁言并记封禁状态(避免封禁降级为受限)`);
				} else {
					console.error('[/ad] finalize 禁言失败:', muteError.message);
				}
			}
		} else {
			// 不在群:永久封禁为主动作
			try {
				await banUserPermanently(chatId, state.targetUserId);
				console.log(`[/ad] 用户 ${state.targetUserId} 不在群内(${userStatus || '状态缺失/查询异常'}),已永久封禁`);
				// 封禁成功 → 标记该用户在本群(state.chatId)状态为"封禁"
				await markUserGroupStatus(env, state.targetUserId, GROUP_MEMBER_STATUS.BANNED, state.chatId);
			} catch (banError) {
				// 用户从未入群等场景,banChatMember 同样返回 400:不回退到禁言,
				// 黑名单已写入,待用户入群时由入群拦截逻辑封禁
				console.error('[/ad] finalize 永久封禁失败(用户不在群无法通过 API 封禁),已记入联网黑名单,待其入群时由入群拦截逻辑处理:', banError.message);
			}
		}
		// 回复场景:删除被举报的广告消息
		if (state.reportedMessageId) {
			try {
				await deleteMessage(chatId, state.reportedMessageId);
			} catch (error) {
				console.error('[/ad] finalize 删除被举报消息失败:', error.message);
			}
		}
	} else {
		console.log(`[/ad] 投票 ${messageId} 已结束(result=${result}),目标用户 ${state.targetUserId} 不处理`);
	}
}

// ========================================================
// 联网黑名单自动查杀(bot 为管理员且有限制成员权限的任意群,含主群(任一))
// ========================================================
// 概要:
// - 触发条件:事件发生在群聊(含主群(任一)与其他群),且 bot 仍是该群管理员
//   (administrator/creator;administrator 还需具备 can_restrict_members 权限,否则禁言/封禁
//   无法执行,模式视为不可用);私聊/频道不触发。
// - 触发事件:① 新成员入群(new_chat_members,仅非主群群聊接线;主群(任一)入群仍走
//   既有封禁级拦截 handleNewChatMemberBots,不接入本查杀) ② 真人发送消息(消息路径,含主群(任一)
//   与其他群)。
// - 新 TGID(users 表无记录):自动建档,active_group_ids 记录本群 + 状态"健康",放行
//   (新用户不可能在 联网黑名单)。
// - 存量 TGID:本群状态为"健康"且 is_blacklisted=1(联网黑名单)→ 禁言 + 本群状态同步"禁言" +
//   群内通知。主群(任一)命中→通知不带按钮(按钮回调在主群会被防御拦截),文案提示管理员用
//   /ban、/unban 命令处置;其他群命中→通知附带"永久封禁 / 加入白名单"按钮(仅本群管理员可点)。
// - 按钮"永久封禁"→ banChatMember 踢出 + 本群状态"封禁";"加入白名单"→ unban + 恢复发言 +
//   状态"白名单"(白名单为本群豁免,不再触发查杀)。
// - 消息路径查杀覆盖主群(任一):主群内 /spam、/ban 只 addToBlacklist(置 is_blacklisted=1)
//   而群内状态仍为"健康"的用户,再次发言即被本查杀禁言并标记,封堵"已拉黑却仍在主群自由发言"漏洞。
// - 非主群内的 /ban /spam /unban 仅维护本群状态,绝不修改 is_blacklisted;
//   is_blacklisted 只代表"联网黑名单"(主群黑名单,GROUP_ID_SET),只能由主群(任一)内的
//   /ad /ban /spam /unban 修改。
const NETKILL_BUTTON_PREFIX = 'cmk:';

const NETKILL_LOG_LABELS = {
	'trigger:skip-not-group-chat': '跳过:非群聊(私聊/频道),不启用联网查杀',
	'trigger:skip-no-db': '跳过:未绑定 D1,无法维护 active_group_ids 群组状态',
	'trigger:skip-bot-not-admin': '跳过:bot 不是当前群管理员(或缺少限制成员权限),联网查杀模式未启用',
	'new-user:record-created': '新 TGID:已在数据库建档(本群状态=健康)',
	'status:skip': '跳过:该用户在本群已有状态(禁言/封禁/白名单/管理员),已处理或豁免,不重复查杀',
	'blacklist:miss': '跳过:本群状态健康,但用户不在联网黑名单',
	'action:mute:start': '开始:命中联网黑名单,执行禁言',
	'action:mute:success': '成功:已禁言并同步本群状态为"禁言"',
	'action:mute:failed': '失败:禁言失败(不写状态、不通知)',
	'action:mute:skipped-banned': '跳过:目标已被封禁,不执行禁言(避免封禁降级为受限),本群状态记为"封禁"',
	'action:delete-message:success': '成功:发言触发的违规消息已删除(防广告在管理员处理前留存)',
	'action:delete-message:failed': '失败:违规消息删除失败(bot 权限不足或消息过老),通知照发',
	'status:admin-detected': '检测:目标用户实为本群管理员,禁言被 TG API 拒绝,记录状态"管理员"避免重复尝试',
	'notify:sent': '已发送联网黑名单通知(主群(任一)无按钮,其他群带管理员按钮)',
	'callback:ban:start': '按钮:本群管理员点击"永久封禁"',
	'callback:ban:success': '按钮:已永久封禁并同步本群状态"封禁"',
	'callback:ban:failed': '按钮:永久封禁失败',
	'callback:wl:start': '按钮:本群管理员点击"加入白名单"',
	'callback:wl:success': '按钮:已加入本群白名单并解除封禁/禁言',
	'callback:wl:failed': '按钮:白名单操作失败'
};

function logNetKill(step, details = {}) {
	const label = NETKILL_LOG_LABELS[step] || step;
	try {
		console.log(`[联网查杀] ${label}: ${JSON.stringify(details)}`);
	} catch (error) {
		console.log(`[联网查杀] ${label}: 日志详情序列化失败：${error.message}`);
	}
}

// getChatMember 原始结果(任意用户/任意群);失败或用户不在群返回 null
async function getChatMemberInfo(chatId, userId) {
	try {
		const url = `https://api.telegram.org/bot${BOT_TOKEN}/getChatMember`;
		const body = { chat_id: chatId, user_id: userId };
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		const result = await response.json();
		if (!response.ok || !result.ok || !result.result) return null;
		return result.result;
	} catch (error) {
		console.error('获取群成员信息失败:', error.message);
		return null;
	}
}

// 任意用户在任意群是否管理员(creator/administrator)
async function checkIfUserIsAdminInChat(userId, chatId) {
	const info = await getChatMemberInfo(chatId, userId);
	return info ? (info.status === 'creator' || info.status === 'administrator') : false;
}

// bot 是否当前群管理员(按群缓存 60s):
// - creator(群主)→ 是;
// - administrator → 要求 can_restrict_members !== false(无"限制成员"权限则无法执行
//   禁言/封禁,视为模式不可用,避免每次消息都产生无效的 restrictChatMember 调用);
// - 其余(member/left/restricted 等)→ 否。
const BOT_CHAT_ADMIN_CACHE_TTL_MS = 60000;
const botChatAdminCache = new Map();
async function checkIfBotIsAdminInChat(chatId) {
	const key = String(chatId);
	const now = Date.now();
	const cached = botChatAdminCache.get(key);
	if (cached && (now - cached.fetchedAt) < BOT_CHAT_ADMIN_CACHE_TTL_MS) {
		return cached.isAdmin;
	}
	const botId = await getBotId();
	if (!botId) return false;
	const info = await getChatMemberInfo(chatId, botId);
	let isAdmin = false;
	if (info?.status === 'creator') {
		isAdmin = true;
	} else if (info?.status === 'administrator') {
		isAdmin = info.can_restrict_members !== false;
	}
	botChatAdminCache.set(key, { isAdmin, fetchedAt: now });
	return isAdmin;
}

// 解除指定群封禁(unbanChatMember,only_if_banned 幂等:未封禁时为成功空操作)
async function unbanUserInChat(chatId, userId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/unbanChatMember`;
	const body = {
		chat_id: chatId,
		user_id: userId,
		only_if_banned: true
	};
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});
	const result = await response.json();
	if (!response.ok || !result.ok) {
		throw new Error(`HTTP error! status: ${response.status}, body: ${JSON.stringify(result)}`);
	}
	console.log(`执行 unbanUserInChat，chat=${chatId} user=${userId}, 响应: ${JSON.stringify(result)}`);
	return result;
}

// 恢复指定群发言权限(restrictChatMember 全权限放开)
async function restrictUserInChat(chatId, userId) {
	const url = `https://api.telegram.org/bot${BOT_TOKEN}/restrictChatMember`;
	const body = {
		chat_id: chatId,
		user_id: userId,
		use_independent_chat_permissions: true,
		permissions: {
			can_send_messages: true,
			can_send_audios: true,
			can_send_documents: true,
			can_send_photos: true,
			can_send_videos: true,
			can_send_video_notes: true,
			can_send_voice_notes: true,
			can_send_polls: true,
			can_send_other_messages: true,
			can_add_web_page_previews: true,
			can_change_info: false,
			can_invite_users: true,
			can_pin_messages: false
		}
	};
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});
	const result = await response.json();
	if (!response.ok || !result.ok) {
		throw new Error(`HTTP error! status: ${response.status}, body: ${JSON.stringify(result)}`);
	}
	console.log(`执行 restrictUserInChat，chat=${chatId} user=${userId}, 响应: ${JSON.stringify(result)}`);
	return result;
}

// 联网查杀通知专用:被查杀用户名脱敏展示(首尾保留、中间 ***,防广告/违规用户名被 bot 复读造成二次传播)。
// 复用 maskDisplayName(Unicode 码点安全,定义见本文件 /ad 区块);脱敏后仍保留 tg://user 链接
// (回调侧 text_mention 实体复原与管理员核对均依赖该链接);无可展示名称时返回 null,
// 由调用方兜底为纯 TGID 链接(TGID 本身无广告内容)。
function formatMaskedUserMention(user) {
	if (!user?.id) return null;
	const displayName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || '';
	if (!displayName) return null;
	return `<a href="tg://user?id=${escapeHtml(user.id)}">${escapeHtml(maskDisplayName(displayName))}</a>`;
}

// 联网查杀"检测详情块"(通知与回调结果文案共用,保证操作后消息上半部分 UI 连续不跳变):
// ⚠️ 标签行 + 联网黑名单命中说明 + 用户/TGID 详情。member 为被查杀用户对象(可为 null,兜底 tgid 链接)。
// 用户名为脱敏展示(与 /spam /ban 封禁通知口径一致,防广告用户名二次传播),脱敏后仍保留 tg://user 链接。
function buildNetKillDetailSection(member, tgid) {
	const mention = (member && formatMaskedUserMention(member))
		|| `<a href="tg://user?id=${escapeHtml(tgid)}">${escapeHtml(tgid)}</a>`;
	return `⚠️ <b>#黑名单用户检测</b>

🚫 该用户存在于 <b>联网黑名单</b> 中，已在本群禁言处理。

👤 用户: ${mention}
📋 TGID: <code>${escapeHtml(tgid)}</code>`;
}

// 从原查杀通知消息实体中恢复被查杀用户对象(text_mention 实体携带 user),
// 供回调结果文案重建详情块以保留用户名显示;找不到(实体缺失/异常)返回 null,由详情块兜底 tgid 链接。
function extractNetKillMemberFromMessage(message, tgid) {
	const entities = message?.entities || [];
	for (const entity of entities) {
		if (entity.type === 'text_mention' && entity.user && String(entity.user.id) === String(tgid)) {
			return entity.user;
		}
	}
	return null;
}

// 构建联网查杀通知文案 + 操作按钮(仅本群管理员可点,业务侧校验)。
// 主群与非主群均带按钮,按钮集与语义按群类型区分(isMain 参数):
// - 主群: 🔨 永久封禁 → 加入联网黑名单(等价主群 /ban)、♻️ 移除黑名单 → 移出联网黑名单并恢复全部主群状态(等价主群 /unban)。
// - 非主群: 🔨 永久封禁 → 本地黑名单封禁、✅ 加入白名单 → 本群白名单(仅维护本群状态)。
function buildNetKillNotification(tgid, member, { isMain = false } = {}) {
	const text = `${buildNetKillDetailSection(member, tgid)}

👇 仅限本群管理员操作：`;
	const replyMarkup = {
		inline_keyboard: [[
			{ text: '🔨 永久封禁', callback_data: `${NETKILL_BUTTON_PREFIX}ban:${tgid}` },
			isMain
				? { text: '♻️ 移除黑名单', callback_data: `${NETKILL_BUTTON_PREFIX}rm:${tgid}` }
				: { text: '✅ 加入白名单', callback_data: `${NETKILL_BUTTON_PREFIX}wl:${tgid}` }
		]]
	};
	return { text, replyMarkup };
}

// 联网黑名单自动查杀主逻辑:
// members 为待检查的 user 对象数组(入群事件取 new_chat_members,普通消息取 [message.from])。
// 适用于 bot 为管理员的任意群聊(含主群(任一)):内部守卫顺序为 chat.type 群聊 → 绑定 D1 →
// bot 是当前群管理员;命中 is_blacklisted 且本群状态"健康" → 禁言 + 本群状态"禁言" + 群内通知
// (主群与非主群均带按钮,按钮集与语义按群类型区分,见 buildNetKillNotification);依赖 D1(active_group_ids / is_blacklisted)。
async function handleNetworkBlacklistKill(chat, members, env, replyToMessageId) {
	if (!chat || !Array.isArray(members) || members.length === 0) return;
	const chatId = chat.id;
	if (chatId === undefined || chatId === null) return;
	if (chat.type !== 'group' && chat.type !== 'supergroup') {
		logNetKill('trigger:skip-not-group-chat', { chatId: chatId.toString(), type: chat.type });
		return;
	}
	if (!isDbReady(env)) {
		logNetKill('trigger:skip-no-db', { chatId: chatId.toString() });
		return;
	}

	// 触发条件:bot 必须是当前群管理员(且有限制成员权限)
	const botIsAdmin = await checkIfBotIsAdminInChat(chatId);
	if (!botIsAdmin) {
		logNetKill('trigger:skip-bot-not-admin', { chatId: chatId.toString() });
		return;
	}

	for (const member of members) {
		if (!member || member.id === undefined || member.id === null) continue;
		if (member.is_bot) continue; // 只处理真人 TGID
		const tgid = String(member.id);
		const row = await dbGetUserKillInfo(env, tgid);
		const decision = decideNetKillAction(row, chatId);

		if (decision.action === 'record') {
			// 新 TGID:建档(本群状态=健康),新用户不可能在黑名单,直接放行
			await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.HEALTHY);
			logNetKill('new-user:record-created', { tgid, chatId: chatId.toString() });
			continue;
		}
		if (decision.action === 'skip') {
			logNetKill(decision.reason === 'not-blacklisted' ? 'blacklist:miss' : 'status:skip',
				{ tgid, chatId: chatId.toString(), ...decision });
			continue;
		}

		// action === 'mute':命中 联网黑名单 → 禁言 + 本群状态同步"禁言" + 群内通知
		// (主群与非主群均带管理员操作按钮,按钮集按群类型区分,见 buildNetKillNotification)
		logNetKill('action:mute:start', { tgid, chatId: chatId.toString() });
		try {
			await muteChatMember(chatId, member.id);
			await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.MUTED);
			logNetKill('action:mute:success', { tgid, chatId: chatId.toString() });
			// 发言触发(replyToMessageId 存在)时,被查杀消息本身可能就是广告:禁言生效后先删除该消息
			// 再发通知,避免管理员未处理期间广告一直留在群内;入群触发无消息可删。
			// mute 失败路径(含目标实为本群管理员)不删除,避免误删管理员消息。
			// deleteMessage 内部自带容错(失败返回 false 不抛错),删除失败仅记日志、通知照发。
			if (replyToMessageId) {
				const deleted = await deleteMessage(chatId, replyToMessageId);
				logNetKill(deleted ? 'action:delete-message:success' : 'action:delete-message:failed',
					{ tgid, chatId: chatId.toString(), messageId: replyToMessageId });
			}
			// 主群与非主群均带按钮,按钮集与语义按群类型区分(主群: ban+rm;非主群: ban+wl)。
			// 变量名 inGroupId 保留(netkill QA 源码锚点依赖),判断来源已改为多主群集合语义
			const inGroupId = isMainGroup(chatId);
			const notification = buildNetKillNotification(tgid, member, { isMain: inGroupId });
			await sendTelegramMessage(chatId, notification.text, notification.replyMarkup, replyToMessageId);
			logNetKill('notify:sent', { tgid, chatId: chatId.toString(), inGroupId });
		} catch (error) {
			const errMsg = String(error?.message || '');
			// 禁言预检发现目标已被封禁:不降级封禁状态。如实记本群状态"封禁"(决策矩阵对
			// 封禁状态 skip,不会重复查杀);用户已被封禁不可见,不发送群内通知、不发
			// answerCallbackQuery(无事发生不打扰,与既有"noops 不进通知"口径一致)。
			if (error && error.code === 'TARGET_ALREADY_BANNED') {
				await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.BANNED);
				logNetKill('action:mute:skipped-banned', { tgid, chatId: chatId.toString() });
				continue;
			}
			// 目标实为本群管理员/群主时 TG API 拒绝 restrict → 记录"管理员"避免每条消息重复尝试
			if (/administrator|chat creator|creator of the chat/i.test(errMsg)) {
				await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.ADMIN);
				logNetKill('status:admin-detected', { tgid, chatId: chatId.toString() });
			}
			logNetKill('action:mute:failed', { tgid, chatId: chatId.toString(), 错误: errMsg });
		}
	}
}

// 处理联网查杀通知的按钮回调。
// 按钮集与语义按群类型区分:主群(任一)允许 ban(加入联网黑名单)/rm(移出联网黑名单并恢复全部主群状态),
// 非主群允许 ban(本地黑名单封禁)/wl(本群白名单);越权组合直接拒绝。
// 返回 true 表示已消费该回调(无论成败),false 表示不是本功能回调(交由 /ad 投票处理)。
async function handleNetworkKillCallbackQuery(callbackQuery, env) {
	const data = callbackQuery.data || '';
	if (!data.startsWith(NETKILL_BUTTON_PREFIX)) return false;

	const message = callbackQuery.message;
	const chatId = message?.chat?.id;
	if (!chatId) {
		try { await answerCallbackQuery(callbackQuery.id); } catch (_) { }
		return true;
	}
	const inGroupId = isMainGroup(chatId);

	const parts = data.split(':');
	const action = parts[1];
	const tgid = parts.slice(2).join(':');
	// 按群类型校验 action:主群允许 ban|rm,非主群允许 ban|wl;越权组合按无效操作处理
	const actionAllowed = inGroupId
		? (action === 'ban' || action === 'rm')
		: (action === 'ban' || action === 'wl');
	if (!actionAllowed || !/^\d+$/.test(tgid)) {
		try { await answerCallbackQuery(callbackQuery.id, '无效操作', true); } catch (_) { }
		return true;
	}

	const operatorId = callbackQuery.from.id;
	// 按钮仅允许当前群管理员点击
	const isAdmin = await checkIfUserIsAdminInChat(operatorId, chatId);
	if (!isAdmin) {
		try { await answerCallbackQuery(callbackQuery.id, '仅限本群管理员操作', true); } catch (_) { }
		return true;
	}

	const messageId = message.message_id;
	const removeButtons = { inline_keyboard: [] };
	// 操作人 mention(callbackQuery.from 必有 id,formatUserMention 不会返回 null;兜底仅防御异常数据)
	const operatorMention = formatUserMention(callbackQuery.from)
		|| `<a href="tg://user?id=${escapeHtml(operatorId)}">${escapeHtml(operatorId)}</a>`;
	// 重建检测详情块(从原消息实体恢复被查杀用户,保留用户名显示):回调结果 = 详情块 + 操作结果,UI 连续不跳变
	const netkillMember = extractNetKillMemberFromMessage(message, tgid);
	const detailSection = buildNetKillDetailSection(netkillMember, tgid);

	if (action === 'ban') {
		logNetKill('callback:ban:start', { tgid, chatId: chatId.toString(), operatorId, inGroupId });
		try {
			if (inGroupId) {
				// 主群语义(等价 /ban):加入联网黑名单。通知发出即意味着禁言已成功,无需重复禁言/改本群状态
				const result = await addToBlacklist(tgid, env, 'ban', operatorId);
				if (result.success || result.alreadyExists) {
					await editMessageText(chatId, messageId,
						`${detailSection}

🔨 <b>已执行 永久封禁</b>
👮 操作人: ${operatorMention}
📌 联网黑名单: 已加入`, removeButtons);
					logNetKill('callback:ban:success', { tgid, chatId: chatId.toString(), operatorId, alreadyExists: Boolean(result.alreadyExists) });
					try { await answerCallbackQuery(callbackQuery.id, result.alreadyExists ? '该用户已在联网黑名单中' : '已永久封禁该用户'); } catch (_) { }
				} else {
					logNetKill('callback:ban:failed', { tgid, chatId: chatId.toString(), operatorId, 错误: result.message });
					try { await answerCallbackQuery(callbackQuery.id, `封禁失败: ${String(result.message).slice(0, 80)}`, true); } catch (_) { }
				}
			} else {
				// 非主群语义:本地黑名单封禁 + 本群状态"封禁"
				await banUserPermanently(chatId, tgid);
				await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.BANNED);
				await editMessageText(chatId, messageId,
					`${detailSection}

🔨 <b>已执行 永久封禁</b>
👮 操作人: ${operatorMention}
📌 本地黑名单: 封禁（已移出本群）`, removeButtons);
				logNetKill('callback:ban:success', { tgid, chatId: chatId.toString(), operatorId });
				try { await answerCallbackQuery(callbackQuery.id, '已永久封禁该用户'); } catch (_) { }
			}
		} catch (error) {
			logNetKill('callback:ban:failed', { tgid, chatId: chatId.toString(), 错误: error.message });
			try { await answerCallbackQuery(callbackQuery.id, `封禁失败: ${String(error.message).slice(0, 80)}`, true); } catch (_) { }
		}
		return true;
	}

	if (action === 'rm') {
		// 主群语义(等价 /unban):移出联网黑名单 + 恢复用户在全部主群的群内状态
		logNetKill('callback:rm:start', { tgid, chatId: chatId.toString(), operatorId });
		try {
			const result = await removeFromBlacklist(tgid, env, operatorId);
			if (result.success || result.notFound) {
				try {
					await restoreUserInAllMainGroups(tgid, env);
				} catch (restoreError) {
					// restoreUserInAllMainGroups 内部已逐群 try-catch,此处兜底防意外抛错
					logNetKill('callback:rm:restore:failed', { tgid, 错误: String(restoreError?.message || '') });
					try { await answerCallbackQuery(callbackQuery.id, `操作失败: ${String(restoreError?.message || '').slice(0, 80)}`, true); } catch (_) { }
					return true;
				}
				await editMessageText(chatId, messageId,
					`${detailSection}

♻️ <b>已执行 移除黑名单</b>
👮 操作人: ${operatorMention}
📌 联网黑名单: 已移除（已解除全部主群限制）`, removeButtons);
				logNetKill('callback:rm:success', { tgid, chatId: chatId.toString(), operatorId, notFound: Boolean(result.notFound) });
				try { await answerCallbackQuery(callbackQuery.id, '已移出联网黑名单'); } catch (_) { }
			} else {
				logNetKill('callback:rm:failed', { tgid, chatId: chatId.toString(), operatorId, 错误: result.message });
				try { await answerCallbackQuery(callbackQuery.id, `操作失败: ${String(result.message).slice(0, 80)}`, true); } catch (_) { }
			}
		} catch (error) {
			logNetKill('callback:rm:failed', { tgid, chatId: chatId.toString(), 错误: error.message });
			try { await answerCallbackQuery(callbackQuery.id, `操作失败: ${String(error.message).slice(0, 80)}`, true); } catch (_) { }
		}
		return true;
	}

	// action === 'wl'(仅非主群):加入本群白名单 + 解除封禁/禁言
	logNetKill('callback:wl:start', { tgid, chatId: chatId.toString(), operatorId });
	try {
		await unbanUserInChat(chatId, tgid);
		try {
			await restrictUserInChat(chatId, tgid);
		} catch (restoreError) {
			// 用户已被踢出且未重新入群 → restrictChatMember 报 USER_NOT_PARTICIPANT,忽略:
			// 白名单状态已记录,待其重新入群时不会触发查杀
			console.log('[联网查杀] 恢复发言权限跳过(用户不在群内):', restoreError.message);
		}
		await dbSetUserGroupStatus(env, tgid, chatId, GROUP_MEMBER_STATUS.WHITELISTED);
		await editMessageText(chatId, messageId,
			`${detailSection}

✅ <b>已执行 加入白名单</b>
👮 操作人: ${operatorMention}
📌 本群状态: 白名单（已解除封禁/禁言，后续不再自动查杀）`, removeButtons);
		logNetKill('callback:wl:success', { tgid, chatId: chatId.toString(), operatorId });
		try { await answerCallbackQuery(callbackQuery.id, '已加入白名单并解除限制'); } catch (_) { }
	} catch (error) {
		logNetKill('callback:wl:failed', { tgid, chatId: chatId.toString(), 错误: error.message });
		try { await answerCallbackQuery(callbackQuery.id, `操作失败: ${String(error.message).slice(0, 80)}`, true); } catch (_) { }
	}
	return true;
}

// ========================================================
// 业务层注入 DB 层管理员判定钩子
// ========================================================
// DB 层(黑名单豁免 / recordUserActivity 管理员状态标记)通过 setGroupAdminChecker 注册的
// 钩子判断"是否任一主群(GROUP_ID_SET)的管理员",自身不直接调 Telegram API(保持 QA 沙箱可测)。
// 此处注入缓存版检查器(按主群 chatId 60s TTL 的管理员名单缓存),高频路径不吃 getChatMember 配额。
// 模块加载时仅注册钩子,不触发任何 API 调用;QA 沙箱切片不含此行,DB 层按无钩子(非管理员)处理。
setGroupAdminChecker(async (tgid) => checkIfUserIsAdminCached(tgid));
