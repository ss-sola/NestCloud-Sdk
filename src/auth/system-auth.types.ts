export interface SystemRuntimeMenuRoute {
  id: number;
  code: string;
  name: string;
  path: string;
  component?: string | null;
  icon?: string | null;
  meta?: Record<string, unknown> | null;
  isEnabled?: boolean;
  isHidden?: boolean;
  children: SystemRuntimeMenuRoute[];
}

export interface SystemRuntimeAccount {
  id: number;
  accountName: string;
  displayName: string;
  avatarUrl?: string;
}

export interface SystemRuntimePermissionCurrentResult {
  account: SystemRuntimeAccount;
  roleCodes: string[];
  menuTree: SystemRuntimeMenuRoute[];
}

export interface SystemPermissionCheckResult {
  allowed: boolean;
  missingPermissionCodes: string[];
}
