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

fn json_number(num: &Numeric) -> AppResult<Value> {
    let value = match num {
        Numeric::Integer(n) if n.unsigned_abs() >= 1 << 53 => Number::from_i128(*n),
        Numeric::Large(_) => None,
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
        self.sum = match (self.sum.take(), &value) {
            (_, Numeric::Large(_)) => None,
            (None, _) if self.count == 0 => Some(value.clone()),
            (None, _) => None,
            (Some(Numeric::Integer(a)), Numeric::Integer(b)) => {
                a.checked_add(*b).map(Numeric::Integer)
            }
            (Some(sum), value) => Some(Numeric::Float(sum.double() + value.double())),
        };
        self.count += 1;
        if self
            .min
            .as_ref()
            .is_none_or(|min| value.compare(min).is_lt())
        {
            self.min = Some(value.clone());
        }
        if self
            .max
            .as_ref()
            .is_none_or(|max| value.compare(max).is_gt())
        {
            self.max = Some(value);
        }
    }

    pub(super) fn finish(&self) -> AppResult<Value> {
        let sum = match &self.sum {
            Some(sum) => json_number(sum)?,
            None if self.count == 0 => json!(0.0),
            None => return Err(invalid("Numeric aggregate overflow")),
        };
        let min = self.min.as_ref().map(json_number).transpose()?;
        let max = self.max.as_ref().map(json_number).transpose()?;
        Ok(json!({"count":self.count,"sum":sum,"min":min,"max":max}))
    }
}

#[cfg(test)]
mod tests {
    use super::{Stats, number};
    use serde_json::json;
    use std::cmp::Ordering;

    #[test]
    fn integral_decimals_are_ordered_even_across_machine_integer_limits() {
        let samples = [
            "-170141183460469231731687303715884105729",
            "-170141183460469231731687303715884105728",
            "-9223372036854775809",
            "-9223372036854775808",
            "9223372036854775808",
            "9223372036854775809.0",
            "9.223372036854775810e18",
            "18446744073709551615",
            "18446744073709551616",
            "170141183460469231731687303715884105727",
            "170141183460469231731687303715884105728",
            "170141183460469231731687303715884105729",
            "1e308",
        ];
        for (i, left) in samples.iter().enumerate() {
            for (j, right) in samples.iter().enumerate() {
                let a = number(&json!(left)).unwrap();
                let b = number(&json!(right)).unwrap();
                assert_eq!(a.compare(&b), i.cmp(&j), "{left} vs {right}");
            }
        }
        for (text, numeric, expected) in [
            ("-9223372036854775809", json!(i64::MIN), Ordering::Less),
            (
                "9.223372036854775809e18",
                json!(1_u64 << 63),
                Ordering::Greater,
            ),
            (
                "9223372036854775809.0",
                json!((1_u64 << 63) + 1),
                Ordering::Equal,
            ),
            (
                "170141183460469231731687303715884105727",
                json!(2_f64.powi(127)),
                Ordering::Less,
            ),
            (
                "170141183460469231731687303715884105728",
                json!(2_f64.powi(127)),
                Ordering::Equal,
            ),
            (
                "-170141183460469231731687303715884105729",
                json!(-2_f64.powi(127)),
                Ordering::Less,
            ),
        ] {
            assert_eq!(
                number(&json!(text))
                    .unwrap()
                    .compare(&number(&numeric).unwrap()),
                expected,
                "{text}"
            );
        }
    }

    #[test]
    fn integer_extrema_outside_json_range_cannot_turn_into_float_aggregates() {
        let summarize = |text: &str| {
            let mut stats = Stats::default();
            stats.add(number(&json!(text)).unwrap());
            stats.finish()
        };
        for text in [
            "-9223372036854775809",
            "18446744073709551616.0",
            "1.9e19",
            "1e308",
        ] {
            assert!(summarize(text).is_err(), "{text}");
        }
        assert_eq!(
            summarize("1.8446744073709551615e19").unwrap()["sum"],
            u64::MAX
        );
        assert_eq!(
            summarize("-9223372036854775808.0").unwrap()["min"],
            i64::MIN
        );
    }
}
