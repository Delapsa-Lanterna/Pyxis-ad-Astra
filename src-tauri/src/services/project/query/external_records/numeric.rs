//! Search compares exact document integers and finite field values without altering the projection.
use super::invalid;
use crate::domain::schema::{self, Numeric};
use crate::errors::AppResult;
use serde_json::{Number, Value, json};

pub(super) fn number(value: &Value) -> Option<Numeric> {
    if let Value::Number(value) = value {
        return Some(Numeric::json_number(value));
    }
    let (raw, parsed) = schema::field_number(value.as_str()?)?;
    Some(Numeric::field(raw, parsed))
}

fn json_number(num: Numeric) -> AppResult<Value> {
    let value = match num {
        Numeric::Integer(n) if n.unsigned_abs() >= 1 << 53 => Number::from_i128(n),
        _ => Number::from_f64(num.double()),
    };
    value
        .map(Value::Number)
        .ok_or_else(|| invalid("Numeric aggregate overflow"))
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
            Some(sum) => json_number(sum)?,
            None if self.count == 0 => json!(0.0),
            None => return Err(invalid("Numeric aggregate overflow")),
        };
        let min = self.min.map(json_number).transpose()?;
        let max = self.max.map(json_number).transpose()?;
        Ok(json!({"count":self.count,"sum":sum,"min":min,"max":max}))
    }
}
