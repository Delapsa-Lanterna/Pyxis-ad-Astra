import { frontendLayerBoundaryRule } from './rules/dependencies/frontend-layer-boundary.mjs';
import { moduleConsumptionBoundaryRule } from './rules/dependencies/module-consumption-boundary.mjs';
import { moduleImportCycleRule } from './rules/dependencies/module-import-cycle.mjs';
import { rustProjectLayerBoundaryRule } from './rules/dependencies/rust-project-layer-boundary.mjs';
import { rustServiceEdgeBoundaryRule } from './rules/dependencies/rust-service-edge-boundary.mjs';
import { sharedTypesBoundaryRule } from './rules/dependencies/shared-types-boundary.mjs';
import { capabilityBoundaryRule } from './rules/capabilities/capability-boundary.mjs';
import { commandBoundaryRule } from './rules/capabilities/command-boundary.mjs';
import { externalInterfaceBoundaryRule } from './rules/capabilities/external-interface-boundary.mjs';
import { rustCommandFunctionsRule } from './rules/capabilities/rust-command-functions.mjs';
import { saveBackendBoundaryRule } from './rules/capabilities/save-backend-boundary.mjs';
import { namingBoundaryRule } from './rules/conventions/naming-boundary.mjs';
import { pathBoundaryRule } from './rules/conventions/path-boundary.mjs';
import { subscriptionRegistrationRule } from './rules/conventions/subscription-registration.mjs';
import { writableStateCopyCycleRule } from './rules/conventions/writable-state-copy-cycle.mjs';
import { repeatedKeyProjectionRule } from './rules/conventions/repeated-key-projection.mjs';
import { unboundedArgumentsRule } from './rules/conventions/unbounded-arguments.mjs';
import { errorBoundaryRule } from './rules/modules/app-feedback/error-boundary.mjs';
import { feedbackBoundaryRule } from './rules/modules/app-feedback/feedback-boundary.mjs';
import { csvDraftBoundaryRule } from './rules/modules/csv-editor/csv-draft-boundary.mjs';
import { csvModuleBoundaryRule } from './rules/modules/csv-editor/csv-module-boundary.mjs';
import { directoryOpeningBoundaryRule } from './rules/modules/directory-opening/directory-opening-boundary.mjs';
import { draftSessionBoundaryRule } from './rules/modules/edit-session/draft-session-boundary.mjs';
import { readTicketBoundaryRule } from './rules/modules/edit-session/read-ticket-boundary.mjs';
import { editorModuleBoundaryRule } from './rules/modules/editors/editor-module-boundary.mjs';
import { editorQueryBoundaryRule } from './rules/modules/editors/editor-query-boundary.mjs';
import { renderingBoundaryRule } from './rules/modules/editors/rendering-boundary.mjs';
import { fileHistoryBoundaryRule } from './rules/modules/file-history/file-history-boundary.mjs';
import { workspaceHistoryBoundaryRule } from './rules/modules/file-history/workspace-history-boundary.mjs';
import { projectSessionBoundaryRule } from './rules/modules/project-session/project-session-boundary.mjs';
import { projectResourcesBoundaryRule } from './rules/modules/resources/project-resources-boundary.mjs';
import { resourceBoundaryRule } from './rules/modules/resources/resource-boundary.mjs';
import { parserBoundaryRule } from './rules/modules/schema/parser-boundary.mjs';
import { schemaModuleBoundaryRule } from './rules/modules/schema/schema-module-boundary.mjs';
import { csvValidationColumnsRule } from './rules/modules/schema/csv-validation-columns.mjs';
import { fieldEditorModuleBoundaryRule } from './rules/modules/field-editor/field-editor-module-boundary.mjs';
import { workspaceModuleBoundaryRule } from './rules/modules/workspace/workspace-module-boundary.mjs';
import { workspacePersistenceBoundaryRule } from './rules/modules/workspace/workspace-persistence-boundary.mjs';
import { moduleStructureRule } from './rules/documentation/module-structure.mjs';
import { moduleOwnershipRule } from './rules/documentation/module-ownership.mjs';
import { ruleBoundaryRule } from './rules/meta/rule-boundary.mjs';
import { capabilityContractBoundaryRule } from './rules/meta/capability-contract-boundary.mjs';
import { effectBoundaryRule } from './rules/dependencies/effect-boundary.mjs';

export const rules = [
  frontendLayerBoundaryRule,
  moduleImportCycleRule,
  moduleConsumptionBoundaryRule,
  rustProjectLayerBoundaryRule,
  rustServiceEdgeBoundaryRule,
  sharedTypesBoundaryRule,
  namingBoundaryRule,
  pathBoundaryRule,
  subscriptionRegistrationRule,
  writableStateCopyCycleRule,
  unboundedArgumentsRule,
  repeatedKeyProjectionRule,
  errorBoundaryRule,
  feedbackBoundaryRule,
  csvDraftBoundaryRule,
  csvModuleBoundaryRule,
  directoryOpeningBoundaryRule,
  draftSessionBoundaryRule,
  readTicketBoundaryRule,
  editorModuleBoundaryRule,
  editorQueryBoundaryRule,
  renderingBoundaryRule,
  fileHistoryBoundaryRule,
  workspaceHistoryBoundaryRule,
  projectSessionBoundaryRule,
  projectResourcesBoundaryRule,
  resourceBoundaryRule,
  parserBoundaryRule,
  schemaModuleBoundaryRule,
  csvValidationColumnsRule,
  fieldEditorModuleBoundaryRule,
  workspaceModuleBoundaryRule,
  workspacePersistenceBoundaryRule,
  capabilityBoundaryRule,
  commandBoundaryRule,
  externalInterfaceBoundaryRule,
  rustCommandFunctionsRule,
  saveBackendBoundaryRule,
  moduleStructureRule,
  moduleOwnershipRule,
  ruleBoundaryRule,
  capabilityContractBoundaryRule,
  effectBoundaryRule,
];
