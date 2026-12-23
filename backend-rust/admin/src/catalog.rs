use crate::{AdminError, escape, format_admin_datetime};
use rusqlite::{Connection, OptionalExtension, types::Value};
use std::{collections::BTreeMap, fmt::Write as _};

pub(super) struct Model {
    pub app: &'static str,
    pub name: &'static str,
    pub singular: &'static str,
    pub plural: &'static str,
    pub representation: &'static str,
    pub ordering: &'static str,
    pub fields: &'static [Field],
}

pub(super) fn model_for(app: &str, name: &str) -> Result<&'static Model, AdminError> {
    MODELS
        .iter()
        .find(|model| (model.app, model.name) == (app, name))
        .ok_or(AdminError::NotFound)
}

pub(super) fn registered_relation(
    app: &str,
    name: &str,
    field_name: &str,
) -> Option<&'static Model> {
    let owner = model_for(app, name).ok()?;
    let field = owner.field(field_name)?;
    match field.kind {
        Related(target) | Multiple(target) => model_for(owner.app, target).ok(),
        _ => None,
    }
}

pub(super) type Choices = &'static [(&'static str, &'static str)];

pub(super) fn choice_label(choices: Choices, value: &str) -> &str {
    choices
        .iter()
        .find_map(|(key, label)| (*key == value).then_some(*label))
        .unwrap_or(value)
}

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Text(usize),
    TextArea,
    Check,
    Choice(Choices),
    Number(bool),
    Money(bool),
    Thousandths,
    Json,
    File,
    Date,
    DateTime,
    Uuid,
    Related(&'static str),
    Multiple(&'static str),
}

use Kind::*;

pub(super) struct Field {
    pub column: &'static str,
    pub label: &'static str,
    pub log_label: &'static str,
    pub kind: Kind,
    pub required: bool,
    pub initial: &'static str,
    pub unique: bool,
}

const fn field(column: &'static str, label: &'static str, kind: Kind) -> Field {
    Field {
        column,
        label,
        log_label: label,
        kind,
        required: !matches!(kind, Check | Multiple(_)),
        initial: "",
        unique: false,
    }
}

impl Field {
    pub fn name(&self) -> &'static str {
        match self.kind {
            Related(_) => self.column.strip_suffix("_id").expect("foreign key column"),
            _ => self.column,
        }
    }

    const fn optional(self) -> Self {
        Self {
            required: false,
            ..self
        }
    }

    const fn initial(self, initial: &'static str) -> Self {
        Self { initial, ..self }
    }

    const fn unique(self) -> Self {
        Self {
            unique: true,
            ..self
        }
    }

    const fn log_as(self, log_label: &'static str) -> Self {
        Self { log_label, ..self }
    }
}

pub(super) const KINDS: Choices = &[("income", "Ingreso"), ("expense", "Gasto")];
pub(super) const MOVEMENT_KINDS: Choices = &[
    KINDS[0],
    KINDS[1],
    ("transfer_in", "Traspaso recibido"),
    ("transfer_out", "Traspaso enviado"),
];
pub(super) const SOURCES: Choices = &[
    ("manual", "Manual"),
    ("csv", "Importación CSV"),
    ("recurring", "Recurrente"),
    ("enable_banking", "Enable Banking"),
];
const ACCOUNT_KINDS: Choices = &[
    ("checking", "Cuenta corriente"),
    ("savings", "Cuenta de ahorro"),
];
const PREDICTION_STATUSES: Choices = &[
    ("suggested", "Sugerida"),
    ("applied", "Aplicada"),
    ("accepted", "Aceptada"),
    ("rejected", "Rechazada"),
    ("failed", "Fallida"),
];
const CONNECTION_STATES: Choices = &[
    ("authorized", "Autorizada"),
    ("needs_reconnect", "Necesita reconexión"),
    ("disconnected", "Desconectada"),
];
const SYNC_STATES: Choices = &[
    ("idle", "Sincronizada"),
    ("syncing", "Sincronizando"),
    ("error", "Error de sincronización"),
];
const RUN_STATES: Choices = &[
    ("queued", "En cola"),
    ("running", "En curso"),
    ("completed", "Completada"),
    ("failed", "Fallida"),
];
const BATCH_STATUSES: Choices = &[("review", "En revisión"), ("completed", "Completada")];
const ROW_STATUSES: Choices = &[
    ("pending", "Pendiente"),
    ("imported", "Importada"),
    ("skipped", "Omitida"),
];
const FREQUENCIES: Choices = &[("monthly", "Mensual"), ("yearly", "Anual")];
const OCCURRENCE_STATES: Choices = &[
    ("pending", "Pendiente"),
    ("confirmed", "Confirmada"),
    ("skipped", "Omitida"),
];

pub(super) const MODELS: &[Model] = &[
    Model {
        app: "auth",
        name: "group",
        singular: "Grupo",
        plural: "Grupos",
        representation: "m.name",
        ordering: "m.name",
        fields: &[
            field("name", "Nombre", Text(150)).unique().log_as("Name"),
            field("permissions", "Permisos", Multiple("permission")).log_as("Permissions"),
        ],
    },
    Model {
        app: "auth",
        name: "user",
        singular: "Usuario",
        plural: "Usuarios",
        representation: "m.username",
        ordering: "m.username",
        fields: &[
            field("username", "Nombre de usuario", Text(150)).log_as("Username"),
            field("first_name", "Nombre", Text(150))
                .optional()
                .log_as("First name"),
            field("last_name", "Apellidos", Text(150))
                .optional()
                .log_as("Last name"),
            field("email", "Dirección de correo electrónico", Text(254))
                .optional()
                .log_as("Email address"),
            field("is_active", "Activo", Check)
                .initial("1")
                .log_as("Active"),
            field("is_staff", "Es staff", Check)
                .initial("0")
                .log_as("Staff status"),
            field("is_superuser", "Estado de superusuario", Check)
                .initial("0")
                .log_as("Superuser status"),
            field("groups", "Grupos", Multiple("group")).log_as("Groups"),
            field(
                "user_permissions",
                "Permisos de usuario",
                Multiple("permission"),
            )
            .log_as("User permissions"),
            field("last_login", "Último inicio de sesión", DateTime)
                .optional()
                .log_as("Last login"),
            field("date_joined", "Fecha de alta", DateTime).log_as("Date joined"),
        ],
    },
    Model {
        app: "ledger",
        name: "account",
        singular: "Cuenta",
        plural: "Cuentas",
        representation: "m.name",
        ordering: "m.name",
        fields: &[
            field("name", "Nombre", Text(80)).unique(),
            field("kind", "Tipo", Choice(ACCOUNT_KINDS)).initial("checking"),
            field("opening_balance", "Saldo inicial", Money(false)).initial("0.00"),
            field("active", "Activa", Check).initial("1"),
            field("color", "Color", Text(7)).initial("#3478F6"),
        ],
    },
    Model {
        app: "ledger",
        name: "attachment",
        singular: "Adjunto",
        plural: "Adjuntos",
        representation: "m.original_name",
        ordering: "m.id DESC",
        fields: &[
            field("transaction_id", "Transaction", Related("transaction")),
            field("file", "Archivo", File),
            field("original_name", "Original name", Text(255)),
            field("content_type", "Content type", Text(100)).optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "automationsettings",
        singular: "Automation settings",
        plural: "Automation settings",
        representation: "'AutomationSettings object (' || m.id || ')'",
        ordering: "m.id DESC",
        fields: &[
            field("llm_enabled", "Llm enabled", Check).initial("1"),
            field("auto_apply_enabled", "Auto apply enabled", Check).initial("0"),
            field("confidence_threshold", "Confidence threshold", Thousandths).initial("0.900"),
        ],
    },
    Model {
        app: "ledger",
        name: "bankaccount",
        singular: "Bank account",
        plural: "Bank accounts",
        representation: "m.display_name",
        ordering: "m.display_name, m.id DESC",
        fields: &[
            field("connection_id", "Connection", Related("bankconnection")),
            field("account_id", "Account", Related("account")).unique(),
            field("remote_uid", "Remote uid", Text(160)).unique(),
            field("identification_hash", "Identification hash", Text(128)).optional(),
            field("display_name", "Display name", Text(160)),
            field("currency", "Currency", Text(3)).initial("EUR"),
            field("remote_balance", "Remote balance", Money(false)).optional(),
            field("balance_updated_at", "Balance updated at", DateTime).optional(),
            field("remote_balance_type", "Remote balance type", Text(4)).optional(),
            field(
                "remote_balance_currency",
                "Remote balance currency",
                Text(3),
            )
            .optional(),
            field(
                "remote_balance_reference_date",
                "Remote balance reference date",
                Date,
            )
            .optional(),
            field(
                "balance_provenance_updated_at",
                "Balance provenance updated at",
                DateTime,
            )
            .optional(),
            field("last_transaction_date", "Last transaction date", Date).optional(),
            field("verified_daily_closes", "Verified daily closes", Json)
                .optional()
                .initial("{}"),
        ],
    },
    Model {
        app: "ledger",
        name: "bankconnection",
        singular: "Bank connection",
        plural: "Bank connections",
        representation: "m.bank_name",
        ordering: "m.bank_name, m.created_at DESC, m.id DESC",
        fields: &[
            field("bank_name", "Bank name", Text(120)),
            field("bank_country", "Bank country", Text(2)).initial("ES"),
            field("session_id", "Session id", Text(120)).unique(),
            field("status", "Status", Choice(CONNECTION_STATES)).initial("authorized"),
            field("sync_status", "Sync status", Choice(SYNC_STATES)).initial("idle"),
            field("sync_started_at", "Sync started at", DateTime).optional(),
            field("authorized_until", "Authorized until", DateTime).optional(),
            field("last_synced_at", "Last synced at", DateTime).optional(),
            field("last_error", "Last error", Text(240)).optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "banksyncrun",
        singular: "Bank sync run",
        plural: "Bank sync runs",
        representation: "'BankSyncRun object (' || m.id || ')'",
        ordering: "m.id DESC",
        fields: &[
            field("connection_id", "Connection", Related("bankconnection")).optional(),
            field("status", "Status", Choice(RUN_STATES)).initial("running"),
            field("imported_count", "Imported count", Number(true)).initial("0"),
            field("pending_count", "Pending count", Number(true)).initial("0"),
            field("error", "Error", Text(240)).optional(),
            field("finished_at", "Finished at", DateTime).optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "banktransaction",
        singular: "Bank transaction",
        plural: "Bank transactions",
        representation: "strftime('%d/%m/%Y', m.booking_date) || ' · ' || m.description",
        ordering: "m.booking_date DESC, m.created_at DESC, m.id DESC",
        fields: &[
            field("bank_account_id", "Bank account", Related("bankaccount")),
            field("remote_id", "Remote id", Text(240)),
            field("booking_date", "Booking date", Date),
            field("description", "Description", Text(240)),
            field("amount", "Amount", Money(false)),
            field("kind", "Kind", Choice(KINDS)),
            field("currency", "Currency", Text(3)).initial("EUR"),
            field("balance_after_amount", "Balance after amount", Money(false)).optional(),
            field("balance_after_currency", "Balance after currency", Text(3)).optional(),
            field(
                "balance_after_conflicted",
                "Balance after conflicted",
                Check,
            )
            .initial("0"),
            field("fingerprint", "Fingerprint", Text(64)),
            field("possible_duplicate", "Possible duplicate", Check).initial("0"),
            field("possible_transfer", "Possible transfer", Check).initial("0"),
            field("status", "Status", Choice(ROW_STATUSES)).initial("pending"),
            field("category_id", "Category", Related("category")).optional(),
            field("transaction_id", "Transaction", Related("transaction"))
                .optional()
                .unique(),
            field(
                "fee_transaction_id",
                "Fee transaction",
                Related("transaction"),
            )
            .optional()
            .unique(),
            field("raw_summary", "Raw summary", Json)
                .optional()
                .initial("{}"),
        ],
    },
    Model {
        app: "ledger",
        name: "budget",
        singular: "Presupuesto",
        plural: "Presupuestos",
        representation: "(SELECT COALESCE(parent.name || ' · ', '') || category.name FROM ledger_category category LEFT JOIN ledger_category parent ON parent.id=category.parent_id WHERE category.id=m.category_id) || ' · ' || strftime('%m/%Y', m.month)",
        ordering: "m.month DESC, (SELECT name FROM ledger_category WHERE id=m.category_id), m.id DESC",
        fields: &[
            field("month", "Mes", Date),
            field("category_id", "Categoría", Related("category")),
            field("limit", "Límite", Money(true)),
        ],
    },
    Model {
        app: "ledger",
        name: "category",
        singular: "Categoría",
        plural: "Categorías",
        representation: "COALESCE((SELECT parent.name || ' · ' FROM ledger_category parent WHERE parent.id=m.parent_id), '') || m.name",
        ordering: "m.kind, (SELECT parent.name FROM ledger_category parent WHERE parent.id=m.parent_id), m.name, m.id DESC",
        fields: &[
            field("name", "Nombre", Text(80)),
            field("kind", "Tipo", Choice(KINDS)),
            field("parent_id", "Categoría principal", Related("category")).optional(),
            field("color", "Color", Text(7)).initial("#8E8E93"),
            field("icon", "Icono", Text(30)).optional(),
            field("active", "Activa", Check).initial("1"),
            field("exclude_from_analytics", "Excluir de estadísticas", Check).initial("0"),
            field("sort_order", "Orden", Number(false)).initial("0"),
            field("is_favorite", "Favorita", Check).initial("0"),
            field("merged_into_id", "Merged into", Related("category")).optional(),
            field("deactivated_at", "Desactivada el", DateTime).optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "categoryprediction",
        singular: "Category prediction",
        plural: "Category predictions",
        representation: "'CategoryPrediction object (' || m.id || ')'",
        ordering: "m.id DESC",
        fields: &[
            field(
                "bank_transaction_id",
                "Bank transaction",
                Related("banktransaction"),
            )
            .unique(),
            field("category_id", "Category", Related("category")).optional(),
            field("model_name", "Model name", Text(100)),
            field("confidence", "Confidence", Thousandths).initial("0.000"),
            field("reason", "Reason", Text(240)).optional(),
            field("status", "Status", Choice(PREDICTION_STATUSES)).initial("suggested"),
        ],
    },
    Model {
        app: "ledger",
        name: "importbatch",
        singular: "Lote de importación",
        plural: "Lotes de importación",
        representation: "m.filename",
        ordering: "m.created_at DESC, m.id DESC",
        fields: &[
            field("filename", "Filename", Text(255)),
            field("account_id", "Account", Related("account")),
            field("profile_id", "Profile", Related("importprofile")).optional(),
            field("status", "Status", Choice(BATCH_STATUSES)).initial("review"),
        ],
    },
    Model {
        app: "ledger",
        name: "importprofile",
        singular: "Perfil de importación",
        plural: "Perfiles de importación",
        representation: "m.name",
        ordering: "m.id DESC",
        fields: &[
            field("name", "Nombre", Text(80)).unique(),
            field("delimiter", "Separador", Text(1)).initial(","),
            field("date_format", "Formato de fecha", Text(30)).initial("%Y-%m-%d"),
            field("date_column", "Columna fecha", Text(80)).initial("date"),
            field("description_column", "Columna concepto", Text(80)).initial("description"),
            field("amount_column", "Columna importe", Text(80)).initial("amount"),
            field("category_column", "Columna categoría", Text(80))
                .optional()
                .initial("category"),
            field("subcategory_column", "Columna subcategoría", Text(80))
                .optional()
                .initial("subcategory"),
        ],
    },
    Model {
        app: "ledger",
        name: "importrow",
        singular: "Fila importada",
        plural: "Filas importadas",
        representation: "m.row_number || ' · ' || m.description",
        ordering: "m.row_number, m.id DESC",
        fields: &[
            field("batch_id", "Batch", Related("importbatch")),
            field("row_number", "Row number", Number(true)),
            field("date", "Date", Date),
            field("description", "Description", Text(180)),
            field("amount", "Amount", Money(false)),
            field("kind", "Kind", Choice(KINDS)),
            field("category_id", "Category", Related("category")).optional(),
            field("fingerprint", "Fingerprint", Text(64)),
            field("possible_duplicate", "Possible duplicate", Check).initial("0"),
            field("status", "Status", Choice(ROW_STATUSES)).initial("pending"),
            field("transaction_id", "Transaction", Related("transaction"))
                .optional()
                .unique(),
        ],
    },
    Model {
        app: "ledger",
        name: "recurringoccurrence",
        singular: "Ocurrencia recurrente",
        plural: "Ocurrencias recurrentes",
        representation: "(SELECT name FROM ledger_recurringrule WHERE id=m.rule_id) || ' · ' || strftime('%d/%m/%Y', m.due_date)",
        ordering: "m.due_date, (SELECT name FROM ledger_recurringrule WHERE id=m.rule_id), m.id DESC",
        fields: &[
            field("rule_id", "Rule", Related("recurringrule")),
            field("due_date", "Fecha efectiva", Date),
            field("amount", "Importe", Money(true)),
            field("status", "Estado", Choice(OCCURRENCE_STATES)).initial("pending"),
            field(
                "reserve_consumed_amount",
                "Reserve consumed amount",
                Money(false),
            )
            .initial("0.00"),
            field(
                "reserve_objective_id",
                "Reserve objective",
                Related("savingsobjective"),
            )
            .optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "recurringrule",
        singular: "Regla recurrente",
        plural: "Reglas recurrentes",
        representation: "m.name",
        ordering: "m.day_of_month, m.name, m.id DESC",
        fields: &[
            field("name", "Nombre", Text(120)),
            field("kind", "Tipo", Choice(KINDS)),
            field("amount", "Importe", Money(true)),
            field("account_id", "Cuenta", Related("account")),
            field("category_id", "Categoría", Related("category")),
            field("frequency", "Frecuencia", Choice(FREQUENCIES)).initial("monthly"),
            field("day_of_month", "Día del mes", Number(true)).initial("1"),
            field("start_date", "Fecha inicial", Date),
            field("end_date", "Fecha final", Date).optional(),
            field("active", "Activa", Check).initial("1"),
            field("notes", "Notas", TextArea).optional(),
        ],
    },
    Model {
        app: "ledger",
        name: "savingsgoal",
        singular: "Objetivo de ahorro",
        plural: "Objetivos de ahorro",
        representation: "printf('%.2f%% o %.2f €', m.percentage, m.minimum)",
        ordering: "m.id DESC",
        fields: &[
            field("percentage", "Porcentaje", Money(false)).initial("20.00"),
            field("minimum", "Mínimo mensual", Money(false)).initial("0.00"),
            field("active", "Activo", Check).initial("1"),
        ],
    },
    Model {
        app: "ledger",
        name: "tag",
        singular: "Etiqueta",
        plural: "Etiquetas",
        representation: "m.name",
        ordering: "m.name",
        fields: &[field("name", "Nombre", Text(40)).unique()],
    },
    Model {
        app: "ledger",
        name: "transaction",
        singular: "Movimiento",
        plural: "Movimientos",
        representation: "strftime('%d/%m/%Y', m.date) || ' · ' || m.description",
        ordering: "m.date DESC, m.created_at DESC, m.id DESC",
        fields: &[
            field("account_id", "Cuenta", Related("account")),
            field("kind", "Tipo", Choice(MOVEMENT_KINDS)),
            field("amount", "Importe", Money(true)),
            field("date", "Fecha", Date),
            field("description", "Concepto", Text(180)),
            field("category_id", "Categoría", Related("category")).optional(),
            field("refund_for_id", "Reembolso de", Related("transaction")).optional(),
            field("notes", "Notas", TextArea).optional(),
            field("tags", "Etiquetas", Multiple("tag")),
            field("source", "Origen", Choice(SOURCES)).initial("manual"),
            field("transfer_group", "Transfer group", Uuid).optional(),
            field(
                "recurring_occurrence_id",
                "Recurring occurrence",
                Related("recurringoccurrence"),
            )
            .optional(),
            field("fingerprint", "Fingerprint", Text(64)).optional(),
            field("allocation_revision", "Allocation revision", Number(true)).initial("0"),
            field("archived", "Archivado", Check).initial("0"),
        ],
    },
];

pub(super) struct Relation {
    pub field: &'static Field,
    pub table: String,
    pub source: String,
    pub target: String,
    pub related_table: String,
}

impl Model {
    pub fn table(&self) -> String {
        format!("{}_{}", self.app, self.name)
    }

    pub fn field(&self, name: &str) -> Option<&'static Field> {
        self.fields.iter().find(|field| field.name() == name)
    }

    pub fn columns(&self) -> impl Iterator<Item = &'static Field> {
        self.fields
            .iter()
            .filter(|field| !matches!(field.kind, Multiple(_)))
    }

    // Django uses the owner's table, field name and model names for these join tables.
    pub fn relation(&self, field: &'static Field) -> Option<Relation> {
        let Multiple(related) = field.kind else {
            return None;
        };
        Some(Relation {
            field,
            table: format!("{}_{}", self.table(), field.name()),
            source: format!("{}_id", self.name),
            target: format!("{related}_id"),
            related_table: format!("{}_{related}", self.app),
        })
    }

    pub fn relations(&self) -> impl Iterator<Item = Relation> {
        self.fields.iter().filter_map(|field| self.relation(field))
    }

    pub fn options(
        &self,
        connection: &Connection,
        kind: Kind,
    ) -> rusqlite::Result<Vec<(i64, String)>> {
        if matches!(kind, Multiple("permission")) {
            let mut statement = connection.prepare(
                "SELECT p.id,c.app_label,c.model,p.name FROM auth_permission p
                 JOIN django_content_type c ON c.id=p.content_type_id
                 ORDER BY c.app_label,c.model,p.codename",
            )?;
            return statement
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        permission_label(
                            &row.get::<_, String>(1)?,
                            &row.get::<_, String>(2)?,
                            &row.get::<_, String>(3)?,
                        ),
                    ))
                })?
                .collect();
        }
        let sql = match kind {
            Related("savingsobjective") => "SELECT id,name FROM ledger_savingsobjective
                 ORDER BY archived,priority,target_date,id"
                .to_owned(),
            Related(name) | Multiple(name) => {
                let target = model_for(self.app, name).expect("registered relation");
                format!(
                    "SELECT m.id, {} FROM {} m ORDER BY {}",
                    target.representation,
                    target.table(),
                    target.ordering
                )
            }
            _ => unreachable!("only model choices have options"),
        };
        object_labels(connection, &sql, [])
    }

    pub fn content_type(&self, db: &Connection) -> rusqlite::Result<Option<i64>> {
        db.query_row(
            "SELECT id FROM django_content_type WHERE app_label=?1 AND model=?2",
            [self.app, self.name],
            |row| row.get(0),
        )
        .optional()
    }

    pub fn object_name(&self, db: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
        let sql = format!(
            "SELECT {} FROM {} m WHERE m.id=?1",
            self.representation,
            self.table()
        );
        db.query_row(&sql, [id], |row| row.get(0)).optional()
    }

    pub fn read_values(
        &self,
        db: &Connection,
        id: i64,
        readonly: bool,
    ) -> Result<BTreeMap<&'static str, Value>, AdminError> {
        let select = self
            .columns()
            .map(|field| {
                let column = format!("\"{}\"", field.column);
                match field.kind {
                    Money(_) => {
                        format!("CASE WHEN {column} IS NOT NULL THEN printf('%.2f',{column}) END")
                    }
                    Date if readonly => format!("strftime('%d/%m/%Y',{column})"),
                    Thousandths if !readonly => format!("printf('%.3f',{column})"),
                    _ => column,
                }
            })
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!("SELECT {select} FROM {} WHERE id=?1", self.table());
        db.query_row(&sql, [id], |row| {
            self.columns()
                .enumerate()
                .map(|(index, field)| Ok((field.column, row.get(index)?)))
                .collect()
        })
        .optional()?
        .ok_or(AdminError::NotFound)
    }

    pub fn description(&self, db: &Connection, id: i64) -> Result<String, AdminError> {
        let record = self.read_values(db, id, true)?;
        let mut body = "<dl>".to_owned();
        for field in self.columns() {
            let value = &record[field.column];
            let label = match (field.kind, value) {
                (Check, Value::Integer(0)) => "No".into(),
                (Check, Value::Integer(_)) => "Sí".into(),
                (Related("savingsobjective"), Value::Integer(id)) => db
                    .query_row(
                        "SELECT name FROM ledger_savingsobjective WHERE id=?1",
                        [id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .unwrap_or_default(),
                (Related(name), Value::Integer(id)) => model_for("ledger", name)?
                    .object_name(db, *id)?
                    .unwrap_or_default(),
                (Choice(choices), Value::Text(value)) => {
                    // Older rows can contain transfer kinds that these forms no longer accept.
                    let choices = if field.column == "kind" && self.name != "account" {
                        MOVEMENT_KINDS
                    } else {
                        choices
                    };
                    choice_label(choices, value).into()
                }
                (DateTime, Value::Text(value)) => format_admin_datetime(value),
                (Thousandths, _) => {
                    let raw = plain(value);
                    raw.parse::<f64>()
                        .map(|number| format!("{number:.3}"))
                        .unwrap_or(raw)
                }
                _ => plain(value),
            };
            let _ = write!(body, "<dt>{}</dt><dd>{}</dd>", field.label, escape(&label));
        }
        for relation in self.relations() {
            let mut statement = db.prepare(&format!(
                "SELECT m.name FROM {} m JOIN {} x ON x.{}=m.id WHERE x.{}=?1 ORDER BY m.name",
                relation.related_table, relation.table, relation.target, relation.source
            ))?;
            let labels = statement
                .query_map([id], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            let _ = write!(
                body,
                "<dt>{}</dt><dd>{}</dd>",
                relation.field.label,
                escape(&labels.join(", "))
            );
        }
        body.push_str("</dl>");
        Ok(body)
    }
}

pub(super) fn plain(value: &Value) -> String {
    match value {
        Value::Text(value) => value.clone(),
        Value::Integer(value) => value.to_string(),
        Value::Real(value) => value.to_string(),
        _ => String::new(),
    }
}

pub(super) fn object_labels(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<(i64, String)>> {
    db.prepare(sql)?
        .query_map(params, |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

fn permission_label(app: &str, model: &str, permission: &str) -> String {
    let app_label = match app {
        "ledger" => "Cents",
        "auth" => "Autenticación y autorización",
        "admin" => "Administración",
        "contenttypes" => "Tipos de contenidos",
        "sessions" => "Sesiones",
        _ => app,
    };
    let model_label = model_for(app, model)
        .map_or_else(|_| model.to_owned(), |model| model.singular.to_lowercase());
    format!("{app_label} | {model_label} | {permission}")
}
