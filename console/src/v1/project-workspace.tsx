// Compatibility re-export of V1AgentWorkspace so Batch 2/3 imports remain unbroken.
export {
  useV1Agent,
  useV1Project,
  V1AgentWorkspace,
  V1ProjectWorkspace,
  type AgentTopologyMode,
  type V1AgentContext,
  type V1ProjectContext,
} from './agent-workspace.tsx';
