import type { JsonObject, Loose } from './common.js';

/** A named constant and its replacement value for a workflow run. */
export interface VariableOverride {
  Name: string;
  Value: string;
}

/** An automation script available to the tenant. */
export interface Script {
  Id: string;
  Name?: string;
  Description?: string | null;
  CategoryId?: number;
  CategoryName?: string;
  Platforms?: string[];
  CreatedBy?: string;
  IsBuiltIn?: boolean;
  FolderPath?: string;
}

/** Target device and parameters for a script run. */
export interface RunScriptRequest {
  /** Device on which the script runs; must be online. */
  DeviceIdentifier: string;
  WebhookUrl?: string;
  [param: string]: unknown;
}

/** Execution details for a script on a device. */
export type ScriptExecution = JsonObject;
/** Response returned when starting an automation run. */
export type RunResult = JsonObject;

/** An automation task and its scheduling and execution settings. */
export interface Task {
  Id: number;
  Name?: string;
  Description?: string | null;
  IsEnabled?: boolean;
  ScopeId?: number | null;
  ScopeName?: string;
  UpdatedAt?: string;
  IsScheduled?: boolean;
  TotalScripts?: number;
  IsBuiltIn?: boolean;
  ContinueOnError?: boolean;
  ExecutionState?: Loose<'Idle' | 'Running'>;
  FolderPath?: string;
}

/** Optional target devices and callback URL for a task run. */
export interface RunTaskRequest {
  /** If omitted, the task runs on its configured scope. */
  DeviceIdentifiers?: string[];
  WebhookUrl?: string;
}

/** Execution details for a task run. */
export interface TaskExecution {
  [key: string]: unknown;
}

/** A device targeted by a task run and its execution status. */
export interface TaskExecutionDevice {
  Identifier: string;
  Name?: string;
  GroupName?: string;
  Description?: string;
  ExecutionStatus?: string;
}

/** A script executed as part of a task run. */
export interface TaskExecutionScript {
  Id: string;
  Name?: string;
  FolderPath?: string;
  Description?: string | null;
  IsSuccessful?: boolean;
}

/** Output captured from a script execution. */
export type ScriptOutput = JsonObject;

/** An automation workflow with its trigger and execution context. */
export interface Workflow {
  Id: number;
  Name?: string;
  Description?: string | null;
  IsEnabled?: boolean;
  TriggerType?: string;
  TriggerSubType?: string;
  UpdatedAt?: string;
  ContextType?: Loose<'Scope' | 'Organization' | 'Device' | 'Deviceless'>;
  ContextItemId?: string | null;
  FolderPath?: string;
}

/** Targets, callback URL and constant overrides for a workflow run. */
export interface RunWorkflowRequest {
  DeviceIdentifiers?: string[];
  WebhookUrl?: string;
  ConstantVariableOverrides?: VariableOverride[];
}

/** Status, timing and steps of a workflow run. */
export interface WorkflowExecution {
  Id: number;
  WorkflowId?: number;
  TargetType?: Loose<'Device' | 'Server'>;
  TargetId?: string | null;
  TriggerType?: string;
  TriggerId?: string;
  Status?: Loose<'Pending' | 'Running' | 'Success' | 'Failed'>;
  CreatedAt?: string;
  CompletedAt?: string | null;
  ConstantVariableOverrides?: VariableOverride[];
  ExecutionSteps?: JsonObject[];
  FolderPath?: string;
}

/** Workflow execution IDs to cancel. */
export interface CancelWorkflowExecutionsRequest {
  ExecutionIds: number[];
}
