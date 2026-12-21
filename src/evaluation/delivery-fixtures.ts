// Synthetic holdout modules based on delivery incidents. Keep the source names,
// symbols and user requests independent of any private checkout or transcript.
export const deliveryModules = [
  ["decisions/publish", "publishDecision", "项目记忆决策发布与冲突检查", "项目记忆满两百条后决策发布失败", "decision 发布冲突", "publish decision"],
  ["decisions/receipt", "lookupReceipt", "回执查询", "写入超时后怎么做回执查询", "receipt 查询不到", "lookup receipt"],
  ["evidence/revision", "verifyRevision", "版本核验", "文件等长修改后版本核验不一致", "revision 核验失败", "verify revision"],
  ["evidence/origin", "checkOrigin", "来源检查", "未提交的工作区修改如何做来源检查", "origin 来源检查", "check origin"],
  ["milestones/acceptance", "confirmAcceptance", "交付验收", "工程测试通过后谁来确认交付验收", "acceptance 验收入口", "confirm acceptance"],
  ["milestones/progress", "trackProgress", "里程碑进度", "里程碑进度停滞在哪里排查", "progress 进度停滞", "track progress"],
  ["dispatch/claim", "claimInstruction", "指令领取", "指令领取后进程退出怎么办", "claim 指令失败", "claim instruction"],
  ["dispatch/checkpoint", "saveCheckpoint", "检查点保存", "检查点保存超时能否重复提交", "checkpoint 保存失败", "save checkpoint"],
  ["evidence/snapshot", "compareSnapshot", "快照比对", "快照比对发现修改时间未变", "snapshot 比对差异", "compare snapshot"],
  ["decisions/review", "reviewCandidate", "候选审核", "候选审核时如何排除重复记录", "candidate 审核流程", "review candidate"],
] as const;
