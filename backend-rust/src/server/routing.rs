//! One declaration per path. Match parameters once and pick the method before
//! reading the body. A method mismatch still goes through the route's policy.

use super::http::{HttpResponse, Request};
use super::multipart::MAX_MULTIPART_BODY_LIMIT;
use backend_rust::{
    attachments::MAX_BYTES as MAX_ATTACHMENT_BODY_LIMIT,
    json_body::DEFAULT_LIMIT as DEFAULT_BODY_LIMIT, query::form_decode,
};
use rusqlite::Connection;
use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthenticatedIdentity {
    pub user_id: i64,
    pub username: String,
    pub expires_at: String,
}

#[derive(Clone, Debug)]
pub struct RequestContext {
    pub authenticated_user: Option<AuthenticatedIdentity>,
    pub csrf_form_token: String,
    pub csrf_cookie_token: String,
    pub csrf_cookie_needs_set: bool,
}

pub struct RouteInput<'a> {
    pub(super) request: &'a mut Request,
    pub(super) query: &'a str,
    pub(super) connection: &'a mut Connection,
    pub(super) database: &'a Path,
    pub(super) body: &'a [u8],
    pub(super) context: &'a RequestContext,
    pub(super) params: &'a RouteParams<'a>,
}

pub type RegisteredHandler = fn(RouteInput<'_>) -> HttpResponse;

#[derive(Clone, Copy)]
pub struct RoutePolicy {
    pub authenticated: bool,
    pub csrf: bool,
    pub body_limit: usize,
}

impl RoutePolicy {
    pub(super) const PUBLIC: Self = Self {
        authenticated: false,
        csrf: false,
        body_limit: DEFAULT_BODY_LIMIT,
    };
    const AUTHENTICATED: Self = Self {
        authenticated: true,
        csrf: false,
        body_limit: DEFAULT_BODY_LIMIT,
    };
    const AUTHENTICATED_CSRF: Self = Self {
        csrf: true,
        ..Self::AUTHENTICATED
    };
}

#[derive(Default, Debug)]
pub struct RouteParams<'a> {
    pub pk: Option<i64>,
    pub application_id: Option<i64>,
    pub year: Option<i64>,
    pub month: Option<i64>,
    pub action: Option<&'a str>,
}

impl<'a> RouteParams<'a> {
    // Invalid IDs must miss the route before we select its access policy.
    fn parse(values: matchit::Params<'_, 'a>) -> Option<Self> {
        let mut params = Self::default();
        for (name, value) in values.iter() {
            if name == "action" && !value.is_empty() {
                params.action = Some(value);
                continue;
            }
            if !value.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let number = Some(value.parse().ok()?);
            match name {
                "pk" => params.pk = number,
                "application_id" => params.application_id = number,
                "year" => params.year = number,
                "month" => params.month = number,
                _ => return None,
            }
        }
        Some(params)
    }
}

/// A submitted field needs an equals sign. In URLs a bare key can also mean
/// an empty value. Keep failures until the caller chooses first, last or valid.
fn fields<'a>(
    query: &'a str,
    bare: Option<&'static str>,
) -> impl DoubleEndedIterator<Item = (&'a str, &'a str)> {
    query.split('&').filter_map(move |pair| {
        pair.split_once('=')
            .or_else(|| bare.map(|value| (pair, value)))
    })
}

pub(super) fn form_pairs(query: &str) -> impl Iterator<Item = (String, String)> {
    fields(query, None).filter_map(|(key, value)| Some((form_decode(key)?, form_decode(value)?)))
}

pub(super) fn form_values<'a>(
    query: &'a str,
    name: &'a str,
) -> impl DoubleEndedIterator<Item = Option<String>> + 'a {
    fields(query, None)
        .filter(move |(key, _)| form_decode(key).as_deref() == Some(name))
        .map(|(_, value)| form_decode(value))
}

pub(super) fn raw_query_value<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    fields(query, None).find_map(|(key, value)| (key == name).then_some(value))
}

pub(super) fn query_fields(
    query: &str,
) -> impl DoubleEndedIterator<Item = (String, Option<String>)> {
    fields(query, Some("")).filter_map(|(key, value)| Some((form_decode(key)?, form_decode(value))))
}

pub(super) fn last_decoded_value(query: &str, name: &str) -> Option<String> {
    query_fields(query)
        .rev()
        .find_map(|(key, value)| value.filter(|_| key == name))
}

pub(super) type Operation = (&'static str, RoutePolicy, RegisteredHandler);

pub(super) const READ: RoutePolicy = RoutePolicy::AUTHENTICATED;
pub(super) const WRITE: RoutePolicy = RoutePolicy::AUTHENTICATED_CSRF;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Body {
    Buffered,
    Stream,
    // Preserve CSRF form-token processing for URL-encoded submissions.
    StreamForm,
}

#[derive(Clone, Copy)]
pub(super) struct Route {
    path: &'static str,
    methods: &'static [Operation],
    // JSON method errors are public. HTML errors follow the original route policy.
    html_fallback: Option<RoutePolicy>,
    // Some legacy 405 responses advertise a different set of methods.
    allow_override: fn(&RouteParams) -> Option<&'static str>,
    body: Body,
}

/// Most routes check the write policy even on a method mismatch. Auth,
/// downloads and legacy read-only paths declare their exceptions explicitly.
pub(super) const fn api(path: &'static str, methods: &'static [Operation]) -> Route {
    Route {
        path,
        methods,
        html_fallback: Some(WRITE),
        allow_override: |_| None,
        body: Body::Buffered,
    }
}

impl Route {
    pub(super) const fn body(self, body: Body) -> Self {
        Self { body, ..self }
    }

    pub(super) const fn fallback(self, policy: Option<RoutePolicy>) -> Self {
        Self {
            html_fallback: policy,
            ..self
        }
    }

    pub(super) const fn legacy_allow(
        self,
        allow_override: fn(&RouteParams) -> Option<&'static str>,
    ) -> Self {
        Self {
            allow_override,
            ..self
        }
    }

    fn allow(&self, params: &RouteParams) -> String {
        if let Some(allow) = (self.allow_override)(params) {
            return allow.into();
        }
        self.methods
            .iter()
            .map(|(method, _, _)| *method)
            .collect::<Vec<_>>()
            .join(", ")
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum MethodError {
    Html(String),
    Json(String),
}

pub(super) struct MatchedRoute<'a> {
    pub policy: RoutePolicy,
    pub body: Body,
    pub params: RouteParams<'a>,
    // A mismatch carries the Allow value for the 405 response.
    pub handler: Result<RegisteredHandler, MethodError>,
}

#[derive(Default)]
pub struct RouteRegistry {
    routes: matchit::Router<Route>,
}

impl RouteRegistry {
    pub(super) fn add(&mut self, route: Route) -> Result<(), &'static str> {
        let Route {
            path,
            methods,
            html_fallback,
            ..
        } = route;
        let max_body = match route.body {
            Body::Buffered => MAX_ATTACHMENT_BODY_LIMIT,
            Body::Stream | Body::StreamForm => MAX_MULTIPART_BODY_LIMIT,
        };
        if !path.starts_with('/')
            || path.contains(['<', '>'])
            || methods.is_empty()
            || html_fallback.is_some_and(|policy| policy.body_limit > max_body)
        {
            return Err("invalid resource");
        }
        for (i, (method, policy, _)) in methods.iter().enumerate() {
            if policy.body_limit > max_body
                || methods[..i].iter().any(|(other, ..)| other == method)
            {
                return Err("invalid or duplicate method");
            }
        }
        self.routes
            .insert(path, route)
            .map_err(|_| "invalid or conflicting path")
    }

    pub(super) fn resolve<'a>(&self, method: &str, path: &'a str) -> Option<MatchedRoute<'a>> {
        let matched = self.routes.at(path).ok()?;
        let route = matched.value;
        let params = RouteParams::parse(matched.params)?;
        let (policy, handler) = match route.methods.iter().find(|(name, ..)| *name == method) {
            Some((_, policy, handler)) => (*policy, Ok(*handler)),
            None => match route.html_fallback {
                Some(policy) => (policy, Err(MethodError::Html(route.allow(&params)))),
                None => (
                    RoutePolicy::PUBLIC,
                    Err(MethodError::Json(route.allow(&params))),
                ),
            },
        };
        Some(MatchedRoute {
            policy,
            handler,
            params,
            body: route.body,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::http::reply;
    use serde_json::json;

    #[test]
    fn query_consumers_keep_their_distinct_selection_and_decoding_rules() {
        let query = "q=first+entry&q=second&q%00=no&%71=last%3F+entry";
        assert_eq!(raw_query_value(query, "q"), Some("first+entry"));
        assert_eq!(
            last_decoded_value(query, "q").as_deref(),
            Some("last? entry")
        );
        assert_eq!(raw_query_value("q", "q"), None);
        let invalid = "q=%&q&%71=good&q=%ff";
        assert_eq!(form_values(invalid, "q").next(), Some(None));
        assert_eq!(form_values(invalid, "q").next_back(), Some(None));
        assert_eq!(
            form_pairs(invalid).collect::<Vec<_>>(),
            [("q".to_owned(), "good".to_owned())]
        );
        assert_eq!(last_decoded_value("q", "q").as_deref(), Some(""));
        assert_eq!(last_decoded_value(invalid, "q").as_deref(), Some("good"));
        assert_eq!(
            query_fields(invalid)
                .map(|(_, value)| value)
                .collect::<Vec<_>>(),
            [None, Some(String::new()), Some("good".to_owned()), None]
        );
    }

    #[test]
    fn route_contracts() {
        let routes = crate::server::application_routes().unwrap();
        let routes_file = include_str!("../../server/tests/http/route_contracts.tsv");
        let desc = |policy: RoutePolicy| {
            let auth = if policy.authenticated {
                "auth"
            } else {
                "public"
            };
            let csrf = if policy.csrf { "+csrf" } else { "" };
            format!("{auth}{csrf}@{}", policy.body_limit)
        };
        let mut actual = String::new();
        let mut paths: Vec<_> = crate::server::ROUTE_GROUPS
            .iter()
            .flat_map(|group| group.iter().map(|route| route.path))
            .collect();
        paths.sort_unstable();
        for path in paths {
            let url = path
                .replace("{pk}", "42")
                .replace("{action}", "category")
                .replace("{application_id}", "8")
                .replace("{year}", "2026")
                .replace("{month}", "11");
            let mismatch = routes.resolve("UNKNOWN", &url).expect(path);
            let error = mismatch.handler.unwrap_err();
            let (kind, allow) = match error {
                MethodError::Html(value) => ("html", value),
                MethodError::Json(value) => ("json", value),
            };
            let mut columns = vec![
                path.to_string(),
                format!("{kind}:{}", desc(mismatch.policy)),
            ];
            for method in [
                "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE",
            ] {
                let route = routes.resolve(method, &url).unwrap();
                if route.handler.is_ok() {
                    let stream = match route.body {
                        Body::Buffered => "",
                        Body::Stream => "+stream",
                        Body::StreamForm => "+stream-form",
                    };
                    columns.push(format!("{method}:{}{stream}", desc(route.policy)));
                }
            }
            columns.push(allow);
            actual.push_str(&columns.join("\t"));
            actual.push('\n');
        }
        assert_eq!(actual, routes_file.replace("\r\n", "\n"));
        let bulk = routes
            .resolve("UNKNOWN", "/api/bank-review/42/bulk/")
            .unwrap();
        assert!(matches!(bulk.handler,Err(MethodError::Html(allow)) if allow=="GET, POST"));
    }

    #[test]
    fn route_registry_rejects_duplicate_registrations() {
        fn handler(_: RouteInput<'_>) -> HttpResponse {
            reply(200, json!({"ok":true}))
        }
        let mut routes = RouteRegistry::default();
        const POLICY: RoutePolicy = RoutePolicy {
            authenticated: true,
            csrf: true,
            body_limit: DEFAULT_BODY_LIMIT,
        };
        assert!(
            routes
                .add(api("/api/accounts/", &[("GET", POLICY, handler)]))
                .is_ok()
        );
        assert!(
            routes
                .add(api("/api/accounts/", &[("GET", POLICY, handler)]))
                .is_err()
        );
        assert!(
            routes
                .add(api("/api/accounts/{pk}/", &[("GET", POLICY, handler)]))
                .is_ok()
        );
        for (value, id) in [("00042", 42), ("0", 0), ("9223372036854775807", i64::MAX)] {
            let path = format!("/api/accounts/{value}/");
            assert_eq!(routes.resolve("GET", &path).unwrap().params.pk, Some(id));
        }
        for value in ["", "+1", "-1", "１", "nope", "9223372036854775808", "1/2"] {
            let path = format!("/api/accounts/{value}/");
            assert!(routes.resolve("GET", &path).is_none());
        }
        assert_eq!(csv_import::MAX_UPLOAD_BYTES, 5 * 1_048_576);
        assert_eq!(MAX_ATTACHMENT_BODY_LIMIT, 10 * 1_048_576);
    }

    #[test]
    fn one_resource_cannot_shadow_another_or_repeat_a_method() {
        const GET: Operation = ("GET", WRITE, |_| reply(200, json!({})));
        const POST: Operation = ("POST", WRITE, GET.2);
        let mut routes = RouteRegistry::default();
        for path in ["x", "/<bad:id>/", "/{}/", "/{pk/"] {
            assert!(routes.add(api(path, &[GET])).is_err());
        }
        assert!(routes.add(api("/x/", &[GET, GET])).is_err());
        assert!(routes.add(api("/x/", &[])).is_err());
        const UNBOUNDED_BUFFER: RoutePolicy = RoutePolicy {
            body_limit: MAX_MULTIPART_BODY_LIMIT,
            ..WRITE
        };
        assert!(
            routes
                .add(api("/x/", &[("POST", UNBOUNDED_BUFFER, GET.2)]))
                .is_err()
        );
        const OVERSIZED: RoutePolicy = RoutePolicy {
            body_limit: MAX_MULTIPART_BODY_LIMIT + 1,
            ..WRITE
        };
        assert!(
            routes
                .add(api("/x/", &[GET]).fallback(Some(OVERSIZED)))
                .is_err()
        );
        assert!(
            routes
                .add(api("/x/", &[("POST", OVERSIZED, GET.2)]))
                .is_err()
        );
        routes.add(api("/x/", &[GET])).unwrap();
        assert!(routes.add(api("/x/", &[POST])).is_err());
        assert_eq!(
            routes.resolve("POST", "/x/").unwrap().handler.unwrap_err(),
            MethodError::Html("GET".into())
        );
    }
}
