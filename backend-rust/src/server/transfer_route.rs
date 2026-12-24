//! HTTP policy adapter for the shared native transfer handler.

use super::{HttpResponse, RouteInput, json_response};
use crate::server::routing::{Route, WRITE, api};
use backend_rust::transfers::post_transfer;

pub(super) const ROUTES: &[Route] = &[api("/api/transfers/", &[("POST", WRITE, dispatch)])];

fn dispatch(
    RouteInput {
        connection,
        body,
        context,
        ..
    }: RouteInput<'_>,
) -> HttpResponse {
    let response = post_transfer(
        connection,
        body,
        context.authenticated_user.as_ref().map(|user| user.user_id),
    );
    if response.status == 500 {
        return super::http::internal_error();
    }
    json_response(response)
}
