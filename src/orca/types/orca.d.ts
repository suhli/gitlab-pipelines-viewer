// Official Orca Plugin Host API 1.x TypeScript declarations (aligned with Orca 1.4.247+ / 1.4.316).
// Kept in-repo so `pnpm typecheck` works in CI without requiring a local Orca CLI installation.

declare module 'orca' {
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

  export type Disposable = { dispose(): void };
  export type DataChange = { key: string };

  export interface PluginRequests {}
  export interface PluginPanelEvents {}

  export type PluginRequestInput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { input: infer I } ? I : undefined;

  export type PluginRequestOutput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { output: infer O } ? O : null;

  export type PluginRequestOptions = { signal?: AbortSignal; timeoutMs?: number };

  export type PluginRequestArgs<K extends keyof PluginRequests> =
    undefined extends PluginRequestInput<K>
      ? [input?: PluginRequestInput<K>, options?: PluginRequestOptions]
      : [input: PluginRequestInput<K>, options?: PluginRequestOptions];

  export type Undeclared<N extends string, Declared> = N extends keyof Declared ? never : N;

  export type PluginBridgeApi = {
    request<K extends keyof PluginRequests>(
      name: K,
      ...args: PluginRequestArgs<K>
    ): Promise<PluginRequestOutput<K>>;
    request<N extends string>(
      name: Undeclared<N, PluginRequests>,
      input?: JsonValue,
      options?: PluginRequestOptions
    ): Promise<JsonValue>;
    on<K extends keyof PluginPanelEvents>(
      event: K,
      handler: (payload: PluginPanelEvents[K]) => void
    ): Disposable;
    on<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      handler: (payload: JsonValue) => void
    ): Disposable;
  };

  export type StorageApi = {
    get(key: string): Promise<JsonValue | null>;
    set(key: string, value: JsonValue): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
    onDidChange(listener: (change: DataChange) => void): Disposable;
  };

  export type SettingsApi = {
    get(): Promise<Record<string, JsonValue>>;
    get(key: string): Promise<JsonValue | undefined>;
    set(key: string, value: JsonValue): Promise<void>;
    onDidChange(listener: (change: DataChange) => void): Disposable;
  };

  export type SecretsApi = {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

declare module 'orca/host' {
  import type {
    DataChange,
    Disposable,
    JsonValue,
    PluginBridgeApi,
    PluginPanelEvents,
    PluginRequestArgs,
    PluginRequestInput,
    PluginRequestOptions,
    PluginRequestOutput,
    PluginRequests,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared
  } from 'orca';

  export type {
    DataChange,
    Disposable,
    JsonValue,
    PluginBridgeApi,
    PluginPanelEvents,
    PluginRequestArgs,
    PluginRequestInput,
    PluginRequestOptions,
    PluginRequestOutput,
    PluginRequests,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared
  };

  export type HostApiVersion = { readonly major: number; readonly minor: number };
  export type HostErrorCode =
    | 'invalid_request'
    | 'invalid_params'
    | 'unknown_method'
    | 'capability_denied'
    | 'consent_required'
    | 'not_permitted'
    | 'rate_limited'
    | 'unavailable'
    | 'action_failed'
    | 'cancelled'
    | 'timeout'
    | 'conflict'
    | 'too_large';

  export type HostCallError = Error & {
    code: HostErrorCode;
    retryable: boolean;
    retryAfterMs?: number;
  };

  export type HostCallOptions = { signal?: AbortSignal };
  export type HostSurface = 'worker' | 'panel' | 'editor';

  export type WorkspaceReadContextResult = {
    workspaceId?: string;
    branch: string;
    displayName: string;
    terminals: { id: string; title?: string }[];
  } | null;

  export type WorkspaceListRow = {
    id: string;
    kind: 'worktree' | 'folder';
    name: string;
    project?: string | null;
    projectId?: string | null;
    path: string;
    branch: string | null;
    hostId: string | null;
  };

  export type ProjectListRow = {
    id: string;
    name: string;
    kind: 'git' | 'folder';
    hostId: string | null;
    path: string;
    hidden?: boolean;
  };

  export type HostMethods = {
    'workspace.readContext': {
      params: Record<string, never> | undefined;
      result: WorkspaceReadContextResult;
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'workspace.list': {
      params: { includeStatus?: boolean } | undefined;
      result: { workspaces: WorkspaceListRow[]; truncated: boolean };
      surfaces: 'worker';
    };
    'project.list': {
      params: Record<string, never> | undefined;
      result: { projects: ProjectListRow[]; truncated: boolean };
      surfaces: 'worker';
    };
    'notifications.show': {
      params: { title: string; body?: string };
      result: { delivered: boolean };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'storage.get': {
      params: { key: string };
      result: { value: JsonValue };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'storage.set': {
      params: { key: string; value: JsonValue };
      result: { ok: true };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'storage.delete': {
      params: { key: string };
      result: { ok: true };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'storage.keys': {
      params: Record<string, never> | undefined;
      result: { keys: string[] };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'secrets.get': {
      params: { key: string };
      result: { value: string | null };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'secrets.set': {
      params: { key: string; value: string };
      result: { ok: true };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'secrets.delete': {
      params: { key: string };
      result: { ok: true };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'secrets.protection': {
      params: Record<string, never> | undefined;
      result: { status: 'os-keyring' | 'unavailable' };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'settings.get': {
      params: Record<string, never> | undefined;
      result: { settings: Record<string, JsonValue> };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'settings.set': {
      params: { key: string; value: JsonValue };
      result: { ok: true };
      surfaces: 'worker' | 'panel' | 'editor';
    };
    'shell.openExternal': {
      params: { url: string };
      result: { opened: boolean; reason?: 'cancelled' | 'consent-unavailable' };
      surfaces: 'panel' | 'editor';
    };
    'plugin.request': {
      params: { name: string; input?: JsonValue; timeoutMs?: number };
      result: { output: JsonValue };
      surfaces: 'panel' | 'editor';
    };
  };

  export type HostMethodName = keyof HostMethods;
  export type HostMethodFor<S extends HostSurface> = {
    [M in HostMethodName]: S extends HostMethods[M]['surfaces'] ? M : never;
  }[HostMethodName];
  export type HostParams<M extends HostMethodName> = HostMethods[M]['params'];
  export type HostResult<M extends HostMethodName> = HostMethods[M]['result'];
  export type HostCallArgs<M extends HostMethodName> = undefined extends HostParams<M>
    ? [params?: HostParams<M>, options?: HostCallOptions]
    : [params: HostParams<M>, options?: HostCallOptions];

  export type HostApi<S extends HostSurface> = {
    call<M extends HostMethodFor<S>>(
      method: M,
      ...args: HostCallArgs<M>
    ): Promise<HostResult<M>>;
    has(method: string): boolean;
  };

  export type PluginEvents = {
    'workspace.created': {
      workspaceId: string;
      workspaceListId?: string;
      kind: 'worktree' | 'folder';
      path: string;
      branch: string;
    };
    'workspace.removed': {
      workspaceId: string;
      workspaceListId?: string;
      kind: 'worktree' | 'folder';
      path: string;
    };
    'workspace.changed': {
      context: WorkspaceReadContextResult;
    };
  };

  export type PluginEventName = keyof PluginEvents;
}

declare module 'orca/worker' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    JsonValue,
    PluginEventName,
    PluginEvents,
    PluginPanelEvents,
    PluginRequestInput,
    PluginRequestOutput,
    PluginRequests,
    SecretsApi,
    SettingsApi,
    StorageApi,
    Undeclared
  } from 'orca/host';

  export type {
    Disposable,
    HostCallError,
    HostErrorCode,
    JsonValue,
    PluginEventName,
    PluginEvents
  } from 'orca/host';

  export type CommandContext = { signal: AbortSignal };
  export type PanelCaller = { id: string; surface: 'panel' | 'editor'; contributionId: string };
  export type PanelRequestContext = { panel: PanelCaller; signal: AbortSignal };

  export type PanelsApi = {
    handle<K extends keyof PluginRequests>(
      name: K,
      handler: (
        input: PluginRequestInput<K>,
        context: PanelRequestContext
      ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
    ): Disposable;
    handle<N extends string>(
      name: Undeclared<N, PluginRequests>,
      handler: (input: JsonValue | undefined, context: PanelRequestContext) => unknown
    ): Disposable;
    post<K extends keyof PluginPanelEvents>(
      event: K,
      payload: PluginPanelEvents[K],
      options?: { panel?: string }
    ): void;
    post<N extends string>(
      event: Undeclared<N, PluginPanelEvents>,
      payload?: JsonValue,
      options?: { panel?: string }
    ): void;
  };

  export type OrcaWorkerApi = {
    readonly api: HostApiVersion;
    readonly commands: {
      register(
        commandId: string,
        handler: (args: unknown, context: CommandContext) => unknown
      ): Disposable;
    };
    readonly events: {
      on<E extends PluginEventName>(
        event: E,
        handler: (payload: PluginEvents[E]) => void | Promise<void>
      ): Disposable;
    };
    readonly host: HostApi<'worker'>;
    readonly panels: PanelsApi;
    readonly storage: StorageApi;
    readonly settings: SettingsApi;
    readonly secrets: SecretsApi;
    readonly grantedCapabilities: readonly string[];
    log(message: string): void;
  };

  export type Activate = (orca: OrcaWorkerApi) => void | Promise<void>;
}

declare module 'orca/frame' {
  import type {
    Disposable,
    HostApi,
    HostApiVersion,
    PluginBridgeApi,
    PluginEvents,
    SecretsApi,
    SettingsApi,
    StorageApi
  } from 'orca/host';

  export type FrameTheme = { colorScheme: 'light' | 'dark' };
  export type FrameEvents = PluginEvents & {
    theme: FrameTheme;
  };

  export type OrcaFrameApi = {
    readonly api: HostApiVersion;
    readonly host: HostApi<'panel' | 'editor'>;
    on<E extends keyof FrameEvents>(
      event: E,
      handler: (payload: FrameEvents[E]) => unknown
    ): Disposable;
    readonly locale: string;
    readonly plugin: PluginBridgeApi;
    readonly storage: StorageApi;
    readonly settings: SettingsApi;
    readonly secrets: SecretsApi;
    readonly shell?: {
      openExternal(
        url: string
      ): Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>;
    };
  };

  global {
    var orca: OrcaFrameApi;
  }
}
