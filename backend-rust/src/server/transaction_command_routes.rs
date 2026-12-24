use super::http::{api_response, failure, internal_error, not_found};
use super::multipart;
use super::runtime_download_routes::{media_root, resolve_media_file};
use super::{HttpResponse, MAX_ATTACHMENT_BODY_LIMIT, RouteInput, reply, with_csrf_cookie};
use crate::server::RoutePolicy;
use crate::server::routing::{READ, Route, WRITE, api};
use backend_rust::json_body::JsonResponse;
use backend_rust::transaction_api::{
    bulk_change_category, create_transaction, create_transaction_json, edit_transaction,
};
use backend_rust::transaction_services::{
    ServiceError, ServiceResult, archive_transaction, reopen_imported_transaction,
};
use serde_json::{Value, json};

/// Register transaction reads and writes; the server's common router owns auth, CSRF, segments and body limits.
const ATTACHMENT: RoutePolicy = RoutePolicy {
    body_limit: MAX_ATTACHMENT_BODY_LIMIT,
    ..WRITE
};
pub(super) const ROUTES: &[Route] = &[
    api(
        "/api/transactions/",
        &[("GET", READ, list), ("POST", ATTACHMENT, handle_collection)],
    )
    .fallback(Some(ATTACHMENT)),
    api(
        "/api/transactions/{pk}/",
        &[("PATCH", ATTACHMENT, handle_detail)],
    )
    .fallback(Some(ATTACHMENT)),
    api(
        "/api/transactions/{pk}/archive/",
        &[("POST", ATTACHMENT, archive)],
    )
    .fallback(Some(ATTACHMENT)),
    api(
        "/api/transactions/{pk}/reopen/",
        &[("POST", ATTACHMENT, reopen)],
    )
    .fallback(Some(ATTACHMENT)),
    api(
        "/api/transactions/bulk-category/",
        &[("POST", ATTACHMENT, handle_bulk_category)],
    )
    .fallback(Some(ATTACHMENT)),
];

pub(super) fn list(input: RouteInput<'_>) -> HttpResponse {
    super::json_response(
        backend_rust::transaction_queries::transaction_list_get_with_preference(
            input.connection,
            input.query,
            super::http::preferences(input.request).as_deref(),
        ),
    )
}

fn archive(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.unwrap_or_default();
    let result=archive_transaction(input.connection,id).map(|removed|json!({
        "ok":true,"removed_type":"transaction","message":"Movimiento archivado.","removed":removed,
    }));
    with_csrf_cookie(lifecycle_response(result), input.context)
}

fn reopen(input: RouteInput<'_>) -> HttpResponse {
    let id = input.params.pk.unwrap_or_default();
    let result = reopen_imported_transaction(input.connection, id).map(|result| {
        let media = media_root(input.database);
        for name in result.attachments_to_delete {
            if resolve_media_file(&media, &name).is_ok()
                && let Err(error) = std::fs::remove_file(media.join(name))
            {
                eprintln!("No se pudo eliminar un adjunto tras reabrir el movimiento: {error}");
            }
        }
        json!({
            "ok":true,"removed_type":"transaction","message":"Movimiento reabierto para revisión.",
            "source":result.source,"target":result.target,"removed":result.removed,
        })
    });
    with_csrf_cookie(lifecycle_response(result), input.context)
}

fn lifecycle_response(result: ServiceResult<Value>) -> HttpResponse {
    match result {
        Ok(body) => reply(200, body),
        Err(ServiceError::Unavailable(_)) => not_found(),
        Err(ServiceError::Domain(error)) => failure(400, error),
        Err(ServiceError::Storage(error)) => {
            eprintln!("No se pudo procesar el ciclo del movimiento: {error}");
            internal_error()
        }
    }
}

fn handle_collection(
    RouteInput {
        request,
        connection,
        database,
        body,
        context,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let media_root = media_root(database);
    let owner = context.authenticated_user.as_ref().map(|user| user.user_id);
    let result = match multipart::content_type(request) {
        Some(content_type) => match multipart::parse(body, content_type, None) {
            Ok((payload, attachment)) => create_transaction(
                connection,
                &Value::Object(payload),
                attachment.as_ref(),
                &media_root,
                owner,
            ),
            Err(error) => Ok(JsonResponse::failure(400, error)),
        },
        _ => match parse_json(body) {
            Ok(payload) => create_transaction_json(connection, &payload, &media_root, owner),
            Err(error) => Ok(JsonResponse::failure(400, error)),
        },
    };
    with_csrf_cookie(api_response(result), context)
}

fn handle_detail(
    RouteInput {
        request,
        connection,
        database,
        body,
        context,
        params,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let Some(id) = params.pk else {
        return not_found();
    };
    let (payload, attachment) = match multipart::content_type(request) {
        Some(content_type) => match multipart::parse(body, content_type, Some("attachment")) {
            Ok((mut fields, upload)) => {
                // Multipart sends every scalar as text. Match the JSON revision contract.
                if let Some(revision) = fields.get_mut("expected_allocation_revision")
                    && let Some(number) = revision.as_str().and_then(|v| v.parse::<i64>().ok())
                {
                    *revision = Value::from(number);
                }
                (Ok(Value::Object(fields)), upload)
            }
            Err(error) => (Err(error), None),
        },
        None => (parse_json(body), None),
    };
    let result = edit_transaction(
        connection,
        id,
        payload.as_ref().map_err(Clone::clone),
        attachment.as_ref(),
        &media_root(database),
        context.authenticated_user.as_ref().map(|user| user.user_id),
    );
    with_csrf_cookie(api_response(result), context)
}

fn handle_bulk_category(
    RouteInput {
        connection,
        body,
        context,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let result = bulk_change_category(connection, &parse_json(body).unwrap_or(Value::Null));
    with_csrf_cookie(api_response(result), context)
}

fn parse_json(body: &[u8]) -> Result<Value, String> {
    backend_rust::json_body::object_or_empty(body).map(Value::Object)
}
