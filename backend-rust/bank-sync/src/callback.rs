use bank_sync::{BankingConfig, EnableBankingClient};
use reqwest::Url;
use serde_json::Value;
use std::env;

const CALLBACK_PATH: &str = "/bancos/enable-banking/callback/";
const LOOKUP_FAILED: &str = "No se pudo consultar la aplicación en Enable Banking.";

pub fn run(origin: &str) -> Result<(), String> {
    let redirect = bank_sync::personal::load()
        .map(|cfg| cfg.redirect_url)
        .unwrap_or_else(|| env::var("ENABLE_BANKING_REDIRECT_URL").unwrap_or_default());
    let return_origin = env::var("ENABLE_BANKING_RETURN_ORIGIN").unwrap_or_default();
    check(
        origin,
        &redirect,
        return_origin.trim_end_matches('/'),
        || {
            let config = BankingConfig::from_env()
                .map_err(|_| LOOKUP_FAILED)?
                .ok_or("La configuración de Enable Banking está incompleta.")?;
            EnableBankingClient::for_http_routes(config)
                .map_err(|_| LOOKUP_FAILED)?
                .application()
                .map_err(|_| LOOKUP_FAILED)
        },
    )?;
    println!("URL de retorno configurada y autorizada: {redirect}");
    Ok(())
}

fn https_origin(value: &str) -> bool {
    value.split_once("://").is_some_and(|(scheme, authority)| {
        scheme.eq_ignore_ascii_case("https")
            && !authority.contains(['/', '\\', '?', '#', '@'])
            && !authority
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
            && Url::parse(value).is_ok_and(|url| url.host_str().is_some())
    })
}

fn check(
    origin: &str,
    redirect: &str,
    return_origin: &str,
    application: impl FnOnce() -> Result<Value, &'static str>,
) -> Result<(), String> {
    let origin = origin.trim_end_matches('/');
    if !https_origin(origin) {
        return Err("Indica únicamente el origen HTTPS de Cuentas.".into());
    }
    if return_origin.is_empty() {
        let expected = format!("{origin}{CALLBACK_PATH}");
        if redirect != expected {
            return Err(format!("ENABLE_BANKING_REDIRECT_URL debe ser {expected}"));
        }
    } else {
        if return_origin != origin {
            return Err(format!("ENABLE_BANKING_RETURN_ORIGIN debe ser {origin}"));
        }
        if !redirect
            .strip_suffix(CALLBACK_PATH)
            .is_some_and(https_origin)
        {
            return Err(
                "ENABLE_BANKING_REDIRECT_URL debe apuntar al callback bancario HTTPS.".into(),
            );
        }
    }
    let application = application()?;
    if !application["redirect_urls"]
        .as_array()
        .is_some_and(|urls| urls.iter().any(|url| url.as_str() == Some(redirect)))
    {
        return Err(format!(
            "Registra esta URL de retorno en Enable Banking: {redirect}"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_exact_origin_and_provider_allowlist() {
        let origin = "https://cuentas.example:8444";
        let redirect = format!("{origin}{CALLBACK_PATH}");
        for invalid in [
            "http://cuentas.example",
            "https://u@cuentas.example",
            "https://cuentas.example/a/..",
            "https://cuentas.example?",
        ] {
            let invalid_redirect = format!("{invalid}{CALLBACK_PATH}");
            assert!(check(invalid, &invalid_redirect, "", || panic!("provider called")).is_err());
        }
        assert!(
            check(origin, &redirect, "https://other.example", || panic!(
                "provider called"
            ))
            .is_err()
        );
        assert!(
            check("https://cuentas.example", &redirect, "", || panic!(
                "provider called"
            ))
            .is_err()
        );
        assert!(check(origin, &redirect, "", || Ok(json!({"redirect_urls": []}))).is_err());
        assert!(check(origin, &redirect, "", || Err(LOOKUP_FAILED)).is_err());
        let near = redirect.trim_end_matches('/');
        assert!(
            check(origin, &redirect, "", || Ok(
                json!({"redirect_urls":[near]})
            ))
            .is_err()
        );
        check(&format!("{origin}/"), &redirect, "", || {
            Ok(json!({"redirect_urls": [near, &redirect]}))
        })
        .unwrap();
        let legacy = format!("https://legacy.example{CALLBACK_PATH}");
        check(origin, &legacy, origin, || {
            Ok(json!({"redirect_urls": [&legacy]}))
        })
        .unwrap();
    }
}
