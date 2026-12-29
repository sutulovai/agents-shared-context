import type { Redis } from "ioredis";

export interface Owner {
  id: string;
  token: string;
  label: string;
}
export interface Participant {
  id: string;
  label: string;
  state: "active" | "waiting";
  paths: string[];
  pathsTotal?: number;
  expiresInMs: number;
  policy?: Policy & { scope: "worktree"; phase: "pending" | "exclusive" };
  reportedStatus?: { text: string; reference?: string; updatedAt: number; stale: boolean };
  waiting?: Wait;
  turn?: { reason: string; since: number };
}
export interface Wait {
  kind: "paths" | "project" | "exclusive" | "merge";
  paths?: string[];
  since: number;
}
export const statusFreshMs = 600000;
export const maxPaths = 256;
export const pathByteLimit = 4096;
export const buildKey = (tree: string) => (tree ? `build:checkout@${tree}` : "build:checkout");
export interface Policy {
  mode: "work" | "stable-build";
  reason: string;
}
export type Operation =
  | "join"
  | "parallel"
  | "claim"
  | "stage"
  | "probe"
  | "project-probe"
  | "project-unwait"
  | "finish"
  | "abandon"
  | "renew"
  | "leave"
  | "exclusive"
  | "share"
  | "veto"
  | "status"
  | "who"
  | "release"
  | "wait-mark"
  | "wait-clear"
  | "sweep"
  | "turn"
  | "turn-release"
  | "turn-check"
  | "relocate";
export interface Reply {
  status:
    | "active"
    | "waiting"
    | "acquired"
    | "conflict"
    | "lost"
    | "occupied"
    | "ok"
    | "full"
    | "exclusive"
    | "pending"
    | "read-only"
    | "released";
  released?: number;
  sessions: Participant[];
  owner?: string;
  label?: string;
  path?: string;
  reason?: string;
  statusDue?: boolean;
  pending?: string[];
  leaseMs?: number;
  since?: number;
}

const transact = `
local key, op, id, token, label, ttl = KEYS[1], unpack(ARGV,1,5)
local function answer(status, sessions, owner, path, reason, ownerLabel, statusDue, pending, lease, released, since)
  return cjson.encode({status=status, sessions=sessions, owner=owner, path=path, reason=reason, label=ownerLabel,statusDue=statusDue,pending=pending,leaseMs=lease,released=released,since=since})
end
local function nowMs()
  local time=redis.call('TIME')
  return tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000)
end
local function hasWork(row) for _,list in pairs(row.pending) do if #list>0 then return true end end return false end
local function normalize(row)
  row.kept=type(row.kept)=='table' and row.kept or {}
  row.pending=type(row.pending)=='table' and row.pending or {}
  row.paths=type(row.paths)=='table' and row.paths or {}
  row.keptOrder=type(row.keptOrder)=='table' and row.keptOrder or {}
  if next(row.kept) and #row.keptOrder==0 then
    for f in pairs(row.kept) do table.insert(row.keptOrder,f) end
  end
  return row
end
local value=redis.call('HGET',key,id)
local self=value and normalize(cjson.decode(value))
if self and self.token~=token and (op=='join' or op=='parallel') then
  if self.policy then return answer('occupied',nil,nil,nil,nil,nil,nil,nil,redis.call('HPTTL',key,'FIELDS',1,id)[1]) end
  self.token=token
  self.label=label
end
if op~='who' and self and self.token~=token then return answer('lost') end
if op=='leave' then
  if not self then return answer('lost') end
  redis.call('HDEL',key,id)
  return answer('ok')
end
if op=='sweep' then
  local target=ARGV[6]
  if target=='' or target==id then return answer('lost') end
  local row=redis.call('HGET',key,target)
  if not row then return answer('lost') end
  redis.call('HDEL',key,target)
  return answer('ok',nil,target,nil,nil,cjson.decode(row).label)
end
if op=='renew' then
  if not self then return answer('lost') end
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('ok')
end
if op=='veto' then
  if self and self.policy and self.policy.request==ARGV[6] then return answer('ok') end
  return answer('lost')
end
if op=='turn-check' then
  if not self or not self.turn then return answer('lost') end
  return answer('ok',nil,nil,nil,self.turn.reason,nil,nil,nil,nil,nil,self.turn.since)
end
if not self and op~='join' and op~='parallel' and op~='who' then return answer('lost') end
if op=='status' then
  if self.state~='active' then return answer('waiting') end
  local deadline=redis.call('HPEXPIRETIME',key,'FIELDS',1,id)[1]
  if deadline<=0 then return answer('lost') end
  self.reportedStatus=cjson.decode(ARGV[6])
  self.reportedStatus.updatedAt=nowMs()
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIREAT',key,deadline,'FIELDS',1,id)
  return answer('ok')
end
if not self and op~='who' and redis.call('HLEN',key)>=128 then return answer('full') end
if op=='project-unwait' then
  if self.projectWaitRequest and self.projectWaitRequest~=ARGV[6] then return answer('ok') end
  self.projectWaitUntil=nil
  self.projectWaitRequest=nil
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('ok')
end
if self and self.projectWaitUntil and (op=='parallel' or op=='claim' or op=='stage' or op=='exclusive') then
  self.projectWaitUntil=nil
  self.projectWaitRequest=nil
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
end
local paths={}
local call=ARGV[6]
local tree=ARGV[10]
local slot='build:checkout'..(tree~='' and '@'..tree or '')
local function same(row) local t=row.tree or '' return tree=='' or t=='' or t==tree end
for i=11,#ARGV do paths[ARGV[i]]=true end
local override=self and self.policy and self.policy.phase=='exclusive' and self.policy.mode=='work'
local peers={}
local gate, gateOwner, gateLabel, draining, drainingLabel, turnOwner, turnLabel, turnReason, turnSince
local now=(op=='project-probe' or op=='who' or call=='status-reminder') and nowMs() or 0
local hasActivePeer=false
local function statusStale(report)
  return not report or now-report.updatedAt>=${statusFreshMs}
end
if op=='who' or op=='join' or op=='parallel' or op=='exclusive' or op=='claim' or op=='stage' or op=='probe' or op=='project-probe' or op=='turn' then
  local rows=redis.call('HGETALL',key)
  for i=1,#rows,2 do
    local p=normalize(cjson.decode(rows[i+1]))
    if p.policy and same(p) then gate=p.policy; gateOwner=rows[i]; gateLabel=p.label end
    if p.turn then turnOwner, turnLabel, turnReason, turnSince = rows[i], p.label, p.turn.reason, p.turn.since end
    if (op=='exclusive' or op=='who') and same(p) and (hasWork(p) or (p.kept[slot] and not (rows[i]==id and p.policy and p.policy.phase=='exclusive'))) then draining, drainingLabel = rows[i], p.label end
    if op=='who' or (rows[i]~=id and p.state=='active') then
      if rows[i]~=id and p.state=='active' then hasActivePeer=true end
      if op=='project-probe' and same(p) and (not p.projectWaitUntil or p.projectWaitUntil<=now or next(p.pending)) then
        table.insert(peers,{id=rows[i],label=p.label})
      end
      if op=='claim' or op=='stage' or op=='probe' then
        for _,f in ipairs(p.paths) do
          if paths[f] and not override then return answer('conflict',nil,rows[i],f,nil,p.label) end
        end
        if op=='probe' and not next(paths) and #p.paths>0 and not override then
          return answer('conflict',nil,rows[i],p.paths[1],nil,p.label)
        end
      elseif op=='who' or (op=='join' and same(p)) then
        local report=op=='who' and p.reportedStatus or nil
        if report then report.stale=statusStale(report) end
        local shown={}
        for i=1,math.min(8,#p.paths) do shown[i]=p.paths[i] end
        table.insert(peers,{id=rows[i],label=p.label,state=p.state,paths=shown,
          pathsTotal=#p.paths,
          reportedStatus=report,
          waiting=p.waiting,
          turn=p.turn,
          policy=p.policy and same(p) and {scope='worktree',mode=p.policy.mode,reason=p.policy.reason,phase=p.policy.phase} or nil,
          expiresInMs=redis.call('HPTTL',key,'FIELDS',1,rows[i])[1]})
      end
    end
  end
end
if op=='who' then return answer('ok',peers,draining) end
if op=='project-probe' then
  local blocked=(gate and gateOwner~=id) or #peers>0
  self.projectWaitUntil=blocked and now+4000 or nil
  if not blocked then self.waiting=nil end
  self.projectWaitRequest=blocked and call or nil
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  if gate and gateOwner~=id then return answer('read-only',nil,gateOwner,nil,nil,gateLabel) end
  if #peers>0 then return answer('waiting',nil,peers[1].id,nil,nil,peers[1].label) end
  return answer('ok')
end
if op=='probe' then
  if not self or self.state~='active' then return answer('waiting') end
  if gate and gateOwner~=id and (gate.phase=='pending' or gate.mode~='stable-build') then
    return answer('read-only',nil,gateOwner,nil,gate.reason,gateLabel)
  end
  if self.waiting then
    self.waiting=nil
    redis.call('HSET',key,id,cjson.encode(self))
    redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  end
  return answer('ok')
end
if op=='turn' then
  if turnOwner and turnOwner~=id then return answer('conflict',nil,turnOwner,nil,turnReason,turnLabel,nil,nil,nil,nil,turnSince) end
  if self.state~='active' then return answer('waiting') end
  local since=self.turn and self.turn.since or nowMs()
  if not self.turn then self.turn={reason=ARGV[8],since=since} end
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('ok',nil,nil,nil,self.turn.reason,nil,nil,nil,nil,nil,since)
end
if op=='turn-release' then
  if not self.turn then return answer('lost') end
  self.turn=nil
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('released')
end
if op=='relocate' then
  self.tree=tree
  self.kept, self.keptOrder, self.paths, self.pending = {}, {}, {}, {}
  self.policy, self.waiting, self.projectWaitUntil, self.projectWaitRequest = nil, nil, nil, nil
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('ok')
end
self=self or {token=token,state='waiting',paths={},label=label,kept={},pending={}}
self.tree=tree
local function collect(set)
  local result={}
  for f in pairs(set) do table.insert(result,f) end
  table.sort(result)
  return result
end
local function keep(row,f)
  if not row.kept[f] then
    row.kept[f]=true
    table.insert(row.keptOrder,f)
  end
end
if op=='wait-mark' or op=='wait-clear' then
  if op=='wait-clear' then self.waiting=nil
  elseif not (self.waiting and self.waiting.kind==call and cjson.encode(self.waiting.paths)==cjson.encode(collect(paths))) then
    self.waiting={kind=call,since=nowMs()}
    if next(paths) then self.waiting.paths=collect(paths) end
  end
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer(op=='wait-mark' and 'waiting' or 'ok')
end
if op=='release' then
  local inFlight={}
  for _,pendingPaths in pairs(self.pending) do for _,f in ipairs(pendingPaths) do inFlight[f]=true end end
  local released,held,order,all=0,{}, {},{}
  for _,f in ipairs(self.keptOrder) do
    if inFlight[f] then
      table.insert(held,f)
      table.insert(order,f)
    elseif self.kept[f] and (next(paths)==nil or paths[f]) then
      self.kept[f]=nil
      released=released+1
    else table.insert(order,f) end
  end
  for f in pairs(paths) do if inFlight[f] and not self.kept[f] then table.insert(held,f) end end
  table.sort(held)
  self.keptOrder=order
  for f in pairs(self.kept) do all[f]=true end
  for _,pendingPaths in pairs(self.pending) do for _,f in ipairs(pendingPaths) do all[f]=true end end
  self.paths=collect(all)
  redis.call('HSET',key,id,cjson.encode(self))
  redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
  return answer('released',nil,nil,nil,nil,nil,nil,held,nil,released)
end
local status='ok'
if op=='parallel' or op=='join' then
  if gate and gateOwner~=id then status='read-only'
  else
    if op=='parallel' or #peers==0 then self.state='active' end
    status=self.state
  end
elseif op=='exclusive' then
  if gate and (gateOwner~=id or self.policy.request~=call) then return answer('read-only',nil,gateOwner,nil,gate.reason,gateLabel) end
  if self.state~='active' then return answer('waiting') end
  self.policy=self.policy or {request=call,mode=ARGV[7],reason=ARGV[8],phase='pending'}
  if not draining then self.policy.phase='exclusive' end
  status=self.policy.phase
  if status=='exclusive' then self.waiting=nil end
  if status=='exclusive' and self.policy.mode=='stable-build' then keep(self,slot) end
elseif op=='share' then
  if not self.policy or self.policy.request~=call then return answer('lost') end
  if self.policy.mode=='stable-build' and self.policy.phase=='exclusive' then self.kept[slot]=nil end
  self.policy=nil
elseif op=='claim' or op=='stage' then
  if gate and (gateOwner~=id or gate.phase=='pending' or
    (gate.mode=='stable-build' and not paths[slot])) then return answer('read-only',nil,gateOwner,nil,gate.reason,gateLabel) end
  if ARGV[9]~='' and (not gate or gateOwner~=id or gate.request~=ARGV[9] or gate.phase~='exclusive') then return answer('lost') end
  if self.state~='active' then return answer('waiting') end
  if op=='claim' then
    for f in pairs(paths) do keep(self,f) end
  else
    local count=0
    for _ in pairs(self.pending) do count=count+1 end
    if count>=32 and not self.pending[call] then return answer('full') end
    for _,f in ipairs(self.pending[call] or {}) do paths[f]=true end
    local union={}
    for f in pairs(paths) do union[f]=true end
    for _,pending in pairs(self.pending) do for _,f in ipairs(pending) do union[f]=true end end
    local total=0
    for _ in pairs(union) do total=total+1 end
    if total>256 then return answer('full') end
    if next(paths) then self.pending[call]=collect(paths) else self.pending[call]=nil end
  end
  status='acquired'
  if op=='claim' then self.waiting=nil end
elseif op=='finish' or op=='abandon' then
  if op=='finish' then for _,f in ipairs(self.pending[call] or {}) do keep(self,f) end end
  self.pending[call]=nil
end
local all={}
for f in pairs(self.kept) do all[f]=true end
for _,pending in pairs(self.pending) do for _,f in ipairs(pending) do all[f]=true end end
while true do
  local total=0
  for _ in pairs(all) do total=total+1 end
  if total<=256 then break end
  local oldest=table.remove(self.keptOrder,1)
  if oldest==nil then break end
  if self.kept[oldest] then
    self.kept[oldest]=nil
    all={}
    for f in pairs(self.kept) do all[f]=true end
    for _,pending in pairs(self.pending) do for _,f in ipairs(pending) do all[f]=true end end
  end
end
self.paths=collect(all)
redis.call('HSET',key,id,cjson.encode(self))
redis.call('HPEXPIRE',key,ttl,'FIELDS',1,id)
local statusDue=call=='status-reminder' and status=='active' and hasActivePeer and statusStale(self.reportedStatus)
local selfPending
if op=='join' or op=='parallel' then
  selfPending={}
  for c in pairs(self.pending) do table.insert(selfPending,c) end
  table.sort(selfPending)
end
return answer(status,peers,status=='read-only' and gateOwner or (status=='pending' and draining or nil),nil,status=='read-only' and gate.reason or nil,(status=='read-only' and gateLabel or nil) or (status=='pending' and drainingLabel or nil),statusDue or nil,selfPending)
`;

type ScriptClient = Redis & { coordTransact?: (...args: unknown[]) => Promise<unknown> };

export async function change(
  redis: Redis,
  key: string,
  op: Operation,
  owner: Owner,
  paths: string[] = [],
  ttl = 600000,
  call = "",
  policy?: Policy,
  expected = "",
  tree = "",
  reason = "",
): Promise<Reply> {
  if (
    !Number.isSafeInteger(ttl) ||
    ttl < 1 ||
    paths.length > maxPaths ||
    paths.some((f) => !f || Buffer.byteLength(f) > pathByteLimit)
  ) {
    throw new RangeError("Invalid lease duration or resource set");
  }
  const client = redis as ScriptClient;
  if (!client.coordTransact) {
    client.defineCommand("coordTransact", { numberOfKeys: 1, lua: transact });
  }
  const raw = await client.coordTransact!(
    key,
    op,
    owner.id,
    owner.token,
    owner.label.slice(0, 100),
    ttl,
    call,
    policy?.mode ?? "",
    policy?.reason.slice(0, 160) ?? reason.slice(0, 160),
    expected,
    tree,
    ...paths,
  );
  const reply = JSON.parse(String(raw)) as Reply;
  if (!Array.isArray(reply.sessions)) reply.sessions = [];
  for (const peer of reply.sessions) if (!Array.isArray(peer.paths)) peer.paths = [];
  if (!Array.isArray(reply.pending)) reply.pending = [];
  return reply;
}
