import { invokeCommand, invokeSaveCommand, type SaveCommandRequest } from '@/shared/runtime/command.runtime';
import type {
  GameLogChunk,
  GameLogCursor,
  JavaProjectAction,
  JavaProjectSnapshot,
  JavaDeploy,
  JavaDeployPreview,
  JavaDeployState,
  WriteResult,
} from '@/shared/types';

export function javaProject(action: JavaProjectAction) {
  return invokeCommand<JavaProjectSnapshot>('java_project', { action });
}
export function readGameLog(cursor: GameLogCursor | null) {
  return invokeCommand<GameLogChunk>('read_game_log', { cursor });
}
export function inspectJavaDeployment(target: string) {
  return invokeCommand<JavaDeployState>('inspect_java_deployment', { target });
}
export function previewJavaDeployment(artifact: JavaDeploy['artifact'], target: string) {
  return invokeCommand<JavaDeployPreview>('preview_java_deployment', { artifact, target });
}
export function deployJavaArtifact(payload: JavaDeploy, request?: SaveCommandRequest) {
  return invokeSaveCommand<WriteResult>('deploy_java_artifact', { payload }, [], request);
}
