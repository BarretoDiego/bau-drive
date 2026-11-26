use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

type Rule = (&'static str, &'static str, &'static [(&'static str, u32)]);

const RULES: &[Rule] = &[
    (
        "nota_fiscal",
        "nota-fiscal",
        &[
            ("nota fiscal", 4),
            ("nf-e", 4),
            ("nfe", 3),
            ("nfs-e", 4),
            ("danfe", 4),
            ("chave de acesso", 3),
            ("icms", 2),
            ("cfop", 2),
            ("invoice", 3),
            ("cnpj", 1),
        ],
    ),
    (
        "contrato",
        "contrato",
        &[
            ("contrato", 4),
            ("clausula", 3),
            ("contratante", 3),
            ("contratado", 3),
            ("locador", 3),
            ("locatario", 3),
            ("vigencia", 2),
            ("rescisao", 2),
            ("testemunha", 2),
            ("agreement", 3),
        ],
    ),
    (
        "comprovante",
        "comprovante",
        &[
            ("comprovante", 4),
            ("pix", 3),
            ("recibo", 3),
            ("transferencia", 2),
            ("pagamento", 2),
            ("autenticacao", 2),
            ("boleto", 3),
            ("receipt", 3),
            ("valor pago", 3),
        ],
    ),
    (
        "documento_pessoal",
        "documento-pessoal",
        &[
            ("carteira nacional de habilitacao", 5),
            ("cnh", 3),
            ("registro geral", 4),
            ("passaporte", 4),
            ("passport", 4),
            ("certidao de nascimento", 4),
            ("certidao de casamento", 4),
            ("titulo de eleitor", 4),
            ("filiacao", 2),
            ("naturalidade", 2),
        ],
    ),
];

static ISO_DATE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b"));
static SHORT_DATE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-]((?:19|20)\d{2})\b")
});
static SPOKEN_DATE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"(?i)\b(0?[1-9]|[12]\d|3[01])\s+de\s+(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\s+de\s+((?:19|20)\d{2})\b",
    )
});
static AMOUNT: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?:R\$|USD|\$|EUR)\s?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})"));
static CNPJ: LazyLock<Regex> = LazyLock::new(|| pattern(r"\b\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}\b"));
static CPF: LazyLock<Regex> = LazyLock::new(|| pattern(r"\b\d{3}\.\d{3}\.\d{3}-\d{2}\b"));

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("static classifier pattern")
}

pub(crate) struct Classification {
    pub(crate) kind: &'static str,
    pub(crate) date: Option<String>,
    pub(crate) tags: Vec<String>,
    pub(crate) entities: Value,
    pub(crate) summary: String,
}

fn normalize(text: &str) -> String {
    text.nfd()
        .filter(|character| !('\u{0300}'..='\u{036f}').contains(character))
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn truncate(text: &str, limit: usize) -> &str {
    let mut remaining = limit;
    for (offset, character) in text.char_indices() {
        let Some(next) = remaining.checked_sub(character.len_utf16()) else {
            return &text[..offset];
        };
        remaining = next;
    }
    text
}

fn entities(regex: &Regex, text: &str, limit: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    regex
        .find_iter(text)
        .map(|m| collapse(m.as_str()))
        .filter(|entity| seen.insert(entity.clone()))
        .take(limit)
        .collect()
}

fn dates(text: &str) -> BTreeSet<String> {
    const MONTHS: [&str; 12] = [
        "janeiro",
        "fevereiro",
        "marco",
        "abril",
        "maio",
        "junho",
        "julho",
        "agosto",
        "setembro",
        "outubro",
        "novembro",
        "dezembro",
    ];
    let mut values: BTreeSet<_> = ISO_DATE
        .find_iter(text)
        .map(|m| m.as_str().to_owned())
        .collect();
    values.extend(
        SHORT_DATE
            .captures_iter(text)
            .map(|m| format!("{}-{:0>2}-{:0>2}", &m[3], &m[2], &m[1])),
    );
    values.extend(SPOKEN_DATE.captures_iter(text).filter_map(|m| {
        let month = normalize(&m[2]);
        let index = MONTHS.iter().position(|name| *name == month)?;
        Some(format!("{}-{:02}-{:0>2}", &m[3], index + 1, &m[1]))
    }));
    values
}

pub(crate) fn classify(file: &str, content: &str) -> Classification {
    let combined = format!("{file}\n{content}");
    let normalized = normalize(&combined);
    let (mut kind, mut tags, mut best_score) = ("outro", Vec::new(), 1);
    for (rule, tag, keywords) in RULES {
        let score = keywords
            .iter()
            .filter(|(word, _)| normalized.contains(word))
            .map(|(_, weight)| weight)
            .sum();
        if score > best_score {
            kind = rule;
            tags = vec![(*tag).to_owned()];
            best_score = score;
        }
    }
    let dates = dates(&combined);
    let date = dates.last().cloned();
    if let Some(date) = &date {
        tags.push(date[..4].to_owned());
    }
    for (tag, terms) in [
        ("pix", &["pix"][..]),
        ("imovel", &["aluguel", "imovel"]),
        ("garantia", &["garantia"]),
        ("contas", &["energia", "agua", "internet"]),
        ("impostos", &["imposto", "irpf", "receita federal"]),
        ("saude", &["saude", "exame", "medico"]),
    ] {
        if terms.iter().any(|term| normalized.contains(term)) {
            tags.push(tag.to_owned());
        }
    }
    let snippet = collapse(content);
    let short = truncate(&snippet, 220);
    let summary = if snippet.is_empty() {
        format!("Arquivo {file}")
    } else if short.len() < snippet.len() {
        format!("{short}…")
    } else {
        snippet
    };
    Classification {
        kind,
        date,
        tags,
        summary,
        entities: json!({
            "dates": dates,
            "amounts": entities(&AMOUNT, &combined, 8),
            "cnpj": entities(&CNPJ, &combined, 5),
            "cpf": entities(&CPF, &combined, 5),
        }),
    }
}
