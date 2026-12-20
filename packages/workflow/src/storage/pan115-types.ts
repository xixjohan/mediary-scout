/**
 * 115 网盘底层 API 共享类型契约（供 executor 与 cookie/open client 共用，避免循环依赖）。
 */

export interface Pan115Item {
  id?: string | number;
  fid?: string | number;
  file_id?: string | number;
  cid?: string | number;
  name?: string;
  n?: string;
  size?: string | number;
  s?: string | number;
  fc?: string | number;
  isDirectory?: boolean;
}

export interface Pan115DirectoryInfo {
  state: boolean;
  path: Array<{
    cid?: string | number;
    name?: string;
  }>;
}

export interface Pan115ActionResult {
  ok: boolean;
  message: string;
  alreadyTransferred?: boolean;
  code?: number;
}

export interface Pan115OfflineTask {
  infoHash: string;
  name: string;
  /** 0–100; 0 with status "waiting"/"downloading" is a non-秒传 in-flight task. */
  percentDone: number;
  /** 115 status code (1=waiting, 2=downloading, 5/-1=failed, ...). */
  status: number;
  statusText: string;
  url: string;
}

export interface Pan115StorageApi {
  createFolder(input: { name: string; parentId: string }): Promise<string>;
  listItems(input: { directoryId: string }): Promise<Pan115Item[]>;
  getDirectoryInfo(input: { directoryId: string }): Promise<Pan115DirectoryInfo | null>;
  receiveShare(input: {
    shareCode: string;
    receiveCode: string;
    directoryId: string;
  }): Promise<Pan115ActionResult>;
  addOfflineTask(input: { url: string; directoryId: string }): Promise<Pan115ActionResult>;
  removeOfflineTask(input: { infoHashes: string[] }): Promise<Pan115ActionResult>;
  listOfflineTasks(input?: { page?: number }): Promise<Pan115OfflineTask[]>;
  moveItems(input: { fileIds: string[]; targetDirectoryId: string }): Promise<Pan115ActionResult>;
  deleteItems(input: { fileIds: string[] }): Promise<Pan115ActionResult>;
  renameFile(input: { fileId: string; newName: string }): Promise<Pan115ActionResult>;
  /** True when read calls (`listItems` / `getDirectoryInfo`) are routed to 115 Open API rather than Cookie webapi. */
  usesOpenReadEngine?(): boolean;
  initUpload?(input: {
    fileName: string;
    fileSize: number;
    directoryId: string;
    fileSha1: string;
    preid?: string;
  }): Promise<{ status: number; fileId?: string; pickCode?: string }>;
}
