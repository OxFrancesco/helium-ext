export interface ExtensionInfo {
  id: string;
  name: string;
  shortName: string;
  description: string;
  version: string;
  enabled: boolean;
  mayDisable: boolean;
  type: string;
  installType: string;
  isSelf?: boolean;
  isComponent?: boolean;
}

export type TabGroupColor =
  | "grey"
  | "blue"
  | "red"
  | "yellow"
  | "green"
  | "pink"
  | "purple"
  | "cyan"
  | "orange";

export interface TabInfo {
  id: number;
  url: string;
  title: string;
  active: boolean;
  discarded: boolean;
  index: number;
}

export interface TabGroupInfo {
  id: number;
  windowId: number;
  title: string;
  color: TabGroupColor;
  collapsed: boolean;
  tabs: TabInfo[];
}

export interface GroupMutationResult {
  group: TabGroupInfo;
  created: boolean;
  added: number;
  skipped: number;
  discarded: number;
}

export interface GroupRemoveResult {
  groupId: number;
  title: string;
  tabCount: number;
  closed: boolean;
}

export interface ProfileInfo {
  dir: string;
  name: string;
  activeTime: number;
}

export interface BridgeMeta {
  pid: number;
  socketPath: string;
  selfId: string;
  profileDir: string | null;
  profileName: string | null;
  profileToken: string | null;
  extensionIds: string[];
}

export type RpcAction =
  | "meta"
  | "ping"
  | "list"
  | "setEnabled"
  | "toggle"
  | "groups.list"
  | "groups.create"
  | "groups.add"
  | "groups.update"
  | "groups.remove";

export interface RpcRequest {
  action: RpcAction;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface RpcResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}
