use crate::errors::AppError;
use crate::models::{
    EntityData, EntityIdentityIntent, EntityIdentityIntentPayload, EntityLocationEntry,
    EntityLocationsPayload, EntityRecord, EntityRecordsPayload, EntityTargetSnapshot,
    QueryEntityListPayload, QueryEntityPayload,
};
use crate::services;

#[command_macros::command(async)]
pub fn query_entity(payload: QueryEntityPayload) -> Result<Option<EntityData>, AppError> {
    services::query_entity(&payload.session_id, payload.kind, &payload.id)
}

#[command_macros::command(async)]
pub fn query_entity_locations(
    payload: EntityLocationsPayload,
) -> Result<Vec<EntityLocationEntry>, AppError> {
    services::query_entity_locations(&payload.session_id)
}

#[command_macros::command(async)]
pub fn query_entity_records(payload: EntityRecordsPayload) -> Result<Vec<EntityRecord>, AppError> {
    services::query_entity_records(&payload.session_id, &payload.selection)
}

#[command_macros::command(async)]
pub fn query_entity_list(payload: QueryEntityListPayload) -> Result<Vec<EntityData>, AppError> {
    services::query_entity_list(&payload.session_id, payload.kind)
}

#[command_macros::command(async)]
pub fn query_entity_edit_target(
    payload: QueryEntityPayload,
) -> Result<EntityTargetSnapshot, AppError> {
    services::query_entity_edit_target(&payload.session_id, payload.kind, &payload.id)
}

#[command_macros::command(async)]
pub fn query_entity_identity_intent(
    payload: EntityIdentityIntentPayload,
) -> Result<EntityIdentityIntent, AppError> {
    services::query_entity_identity_intent(&payload.session_id, &payload.source, &payload.next_id)
}
