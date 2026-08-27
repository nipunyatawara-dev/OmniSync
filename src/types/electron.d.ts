export type ProtectedFolderName = "Documents" | "Desktop" | "Downloads";

export type PrivacyPane = "full-disk-access" | "documents" | "desktop" | "downloads";

export interface SystemPermissionsStatus {
  platform: NodeJS.Platform;
  /** Always true on non-macOS platforms; there's nothing equivalent to check. */
  fullDiskAccess: boolean;
}

export interface FolderAccessResult {
  granted: boolean;
  error?: string;
}

export interface MessageBoxOptions {
  type?: "none" | "info" | "error" | "question" | "warning";
  title?: string;
  message: string;
  detail?: string;
  buttons?: string[];
  defaultId?: number;
  cancelId?: number;
}

export interface MessageBoxResult {
  response: number;
  checkboxChecked?: boolean;
}

export interface SystemThemeStatus {
  shouldUseDarkColors: boolean;
  themeSource?: string;
}

export interface ContextMenuItem {
  id?: string;
  label?: string;
  type?: "normal" | "separator" | "submenu";
  enabled?: boolean;
  submenu?: ContextMenuItem[];
}

export interface RecentWorkspaceItem {
  id: string;
  name?: string;
  workspacePath?: string;
}

declare global {
  interface Window {
    electron?: {
      selectDirectory: () => Promise<string | null>;
      checkSystemPermissions?: () => Promise<SystemPermissionsStatus>;
      requestFolderAccess?: (folder: ProtectedFolderName) => Promise<FolderAccessResult>;
      openPrivacySettings?: (pane: PrivacyPane) => Promise<boolean>;
      revealInFinder?: (targetPath: string) => Promise<boolean>;
      setWindowTitle?: (title: string) => Promise<boolean>;
      getSystemTheme?: () => Promise<SystemThemeStatus>;
      showMessageBox?: (options: MessageBoxOptions) => Promise<MessageBoxResult>;
      showContextMenu?: (items: ContextMenuItem[]) => Promise<string | null>;
      updateDockMenu?: (recentWorkspaces: RecentWorkspaceItem[]) => Promise<boolean>;
      onSystemThemeUpdated?: (callback: (data: SystemThemeStatus) => void) => () => void;
      onMenuAction?: (callback: (action: string, payload?: unknown) => void) => () => void;
    };
  }
}

export {};
