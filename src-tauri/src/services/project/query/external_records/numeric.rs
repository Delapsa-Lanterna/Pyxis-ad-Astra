//! Search compares exact document integers and finite field values without altering the projection.
use super::invalid;
use crate::domain::schema;
use crate::errors::AppResult;
use serde_json::{Number, Value, json};
use std::cmp::Ordering;

#[derive(Clone, Copy)]
pub(super) enum Numeric {
    Integer(i128),
    Float(f64),
}

pub(super) fn number(value: &Value) -> Option<Numeric> {
    if let Some(integer) = value.as_i64() {
        return Some(Numeric::Integer(integer.into()));
    }
    if let Some(integer) = value.as_u64() {
        return Some(Numeric::Integer(integer.into()));
    }
    if let Some(float) = value.as_f64() {
        return Some(Numeric::Float(float));
    }
    let (raw, parsed) = schema::field_number(value.as_str()?)?;
    let integer = raw
        .parse::<u64>()
        .ok()
        .map(i128::from)
        .or_else(|| schema::field_integer(raw, parsed).map(i128::from));
    Some(integer.map_or(Numeric::Float(parsed), Numeric::Integer))
}

impl Numeric {
    pub(super) fn compare(self, other: Self) -> Ordering {
        match (self, other) {
            (Self::Integer(a), Self::Integer(b)) => a.cmp(&b),
            (Self::Float(a), Self::Float(b)) => a.partial_cmp(&b).expect("finite values"),
            // Individual integers fit i64 or u64. Saturating an even larger float at an
            // i128 endpoint still orders it correctly. Compare the fraction only on ties.
            (Self::Integer(a), Self::Float(b)) => a
                .cmp(&(b as i128))
                .then_with(|| 0.0_f64.partial_cmp(&b.fract()).expect("finite fraction")),
            (Self::Float(_), Self::Integer(_)) => other.compare(self).reverse(),
        }
    }

    fn double(self) -> f64 {
        match self {
            Self::Integer(n) => n as f64,
            Self::Float(n) => n,
        }
    }

    fn json(self) -> AppResult<Value> {
        let value = match self {
            Self::Integer(n) if n.unsigned_abs() >= 1 << 53 => Number::from_i128(n),
            _ => Number::from_f64(self.double()),
        };
        value
            .map(Value::Number)
            .ok_or_else(|| invalid("Numeric aggregate overflow"))
    }
}

#[derive(Default)]
pub(super) struct Stats {
    count: usize,
    sum: Option<Numeric>,
    min: Option<Numeric>,
    max: Option<Numeric>,
}

impl Stats {
    pub(super) fn add(&mut self, value: Numeric) {
        self.sum = match (self.sum, value) {
            (None, _) if self.count == 0 => Some(value),
            (None, _) => None,
            (Some(Numeric::Integer(a)), Numeric::Integer(b)) => {
                a.checked_add(b).map(Numeric::Integer)
            }
            (Some(sum), value) => Some(Numeric::Float(sum.double() + value.double())),
        };
        self.count += 1;
        if self.min.is_none_or(|min| value.compare(min).is_lt()) {
            self.min = Some(value);
        }
        if self.max.is_none_or(|max| value.compare(max).is_gt()) {
            self.max = Some(value);
        }
    }

    pub(super) fn finish(self) -> AppResult<Value> {
        let sum = match self.sum {
            Some(sum) => sum.json()?,
            None if self.count == 0 => json!(0.0),
            None => return Err(invalid("Numeric aggregate overflow")),
        };
        let min = self.min.map(Numeric::json).transpose()?;
        let max = self.max.map(Numeric::json).transpose()?;
        Ok(json!({"count":self.count,"sum":sum,"min":min,"max":max}))
    }
}
