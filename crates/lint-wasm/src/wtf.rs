//! The C++ functions `bun lint`'s rules link against that bun_wasm_stubs doesn't have, ported: WebKit's
//! `Number.prototype.toFixed`, `toPrecision` and `toExponential` (bun/src/jsc/bindings/NumberConversions.cpp), and
//! ICU's normalization (`String.prototype.normalize`, bun_icu_normalize.cpp; only `json/no-unnormalized-keys` uses
//! it).
//!
//! The numbers follow ECMAScript's algorithms: from the exact decimal value of the double, rounding a tie to the larger
//! magnitude ("if there are two such n, pick the larger n").

#![allow(non_snake_case)]

/// The significant digits of `x`'s exact decimal value (no leading zeros) and the exponent of the first:
/// `x = d0.d1d2… × 10^exponent`. `x` is finite and not 0.
fn exact(x: f64) -> (Vec<u8>, i32) {
    // A double has at most 767 significant decimal digits; Rust prints exact digits for a given precision.
    let text = format!("{:.800e}", x.abs());
    let (mantissa, exponent) = text.split_once('e').unwrap();
    let mut digits: Vec<u8> = mantissa.bytes().filter(u8::is_ascii_digit).collect();
    while digits.len() > 1 && digits.last() == Some(&b'0') {
        digits.pop();
    }
    (digits, exponent.parse().unwrap())
}

/// The first `keep` digits of `digits`, rounded half up on the rest. Returns them (`keep` long, or `keep + 1` with a
/// leading `1` when rounding carried out of the first digit). `keep` may be 0.
fn round(digits: &[u8], keep: usize) -> Vec<u8> {
    let mut out: Vec<u8> = digits.iter().copied().take(keep).collect();
    out.resize(keep, b'0');
    if digits.get(keep).is_some_and(|&d| d >= b'5') {
        let mut i = keep;
        loop {
            if i == 0 {
                out.insert(0, b'1');
                break;
            }
            i -= 1;
            if out[i] == b'9' {
                out[i] = b'0';
            } else {
                out[i] += 1;
                break;
            }
        }
    }
    out
}

/// `x` to `p` significant digits: the digits and the exponent of the first.
fn significant(x: f64, p: usize) -> (Vec<u8>, i32) {
    let (digits, exponent) = exact(x);
    let mut rounded = round(&digits, p);
    if rounded.len() > p {
        rounded.truncate(p);
        return (rounded, exponent + 1);
    }
    (rounded, exponent)
}

fn exponent_text(e: i32) -> String {
    format!("e{}{}", if e < 0 { '-' } else { '+' }, e.unsigned_abs())
}

fn sign(x: f64) -> &'static str {
    if x < 0.0 { "-" } else { "" }
}

pub fn to_fixed(x: f64, f: usize) -> String {
    let n = if x == 0.0 {
        Vec::new()
    } else {
        let (digits, exponent) = exact(x);
        let keep = exponent + 1 + f as i32;
        if keep < 0 { Vec::new() } else { round(&digits, keep as usize) }
    };
    let mut n = String::from_utf8(n).unwrap();
    if n.len() <= f {
        n = format!("{}{n}", "0".repeat(f + 1 - n.len()));
    }
    let point = n.len() - f;
    let n = if f == 0 { n } else { format!("{}.{}", &n[..point], &n[point..]) };
    format!("{}{n}", sign(x))
}

pub fn to_exponential(x: f64, f: Option<usize>) -> String {
    let (digits, e) = match (x == 0.0, f) {
        (true, f) => (vec![b'0'; f.unwrap_or(0) + 1], 0),
        // As many digits as it takes: the shortest that reads back as `x`.
        // Between two as short, the nearer; at a tie (JSC's double-conversion) the even one, where Rust can pick the
        // other.
        (false, None) => {
            let text = format!("{:e}", x.abs());
            let (mantissa, exponent) = text.split_once('e').unwrap();
            let shortest: Vec<u8> = mantissa.bytes().filter(u8::is_ascii_digit).collect();
            let (digits, e) = exact(x);
            let tie = digits.get(shortest.len()) == Some(&b'5') && digits.len() == shortest.len() + 1;
            let even = shortest.last().is_some_and(|d| (d - b'0') % 2 == 0);
            match tie && !even {
                true => {
                    let mut down: Vec<u8> = digits[..shortest.len()].to_vec();
                    let text = format!("{}.{}e{e}", down[0] as char, str::from_utf8(&down[1..]).unwrap());
                    if text.parse::<f64>() == Ok(x.abs()) && down.last().is_some_and(|d| (d - b'0') % 2 == 0) {
                        (std::mem::take(&mut down), e)
                    } else {
                        (shortest, exponent.parse().unwrap())
                    }
                }
                false => (shortest, exponent.parse().unwrap()),
            }
        }
        (false, Some(f)) => significant(x, f + 1),
    };
    let digits = String::from_utf8(digits).unwrap();
    let mantissa = if digits.len() == 1 { digits } else { format!("{}.{}", &digits[..1], &digits[1..]) };
    format!("{}{mantissa}{}", sign(x), exponent_text(e))
}

pub fn to_precision(x: f64, p: usize) -> String {
    let (digits, e) = if x == 0.0 { (vec![b'0'; p], 0) } else { significant(x, p) };
    let digits = String::from_utf8(digits).unwrap();
    let body = if e < -6 || e >= p as i32 {
        let mantissa = if p == 1 { digits } else { format!("{}.{}", &digits[..1], &digits[1..]) };
        format!("{mantissa}{}", exponent_text(e))
    } else if e == p as i32 - 1 {
        digits
    } else if e >= 0 {
        let point = e as usize + 1;
        format!("{}.{}", &digits[..point], &digits[point..])
    } else {
        format!("0.{}{digits}", "0".repeat((-(e + 1)) as usize))
    };
    format!("{}{body}", sign(x))
}

fn put(buf: *mut u8, text: String) -> usize {
    // At most 124 bytes: `-`, 21 digits, `.` and 100 digits.
    unsafe { core::ptr::copy_nonoverlapping(text.as_ptr(), buf, text.len()) };
    text.len()
}

#[unsafe(no_mangle)]
extern "C" fn WTF__numberToFixed(buf: *mut u8, number: f64, fraction_digits: u32) -> usize {
    put(buf, to_fixed(number, fraction_digits as usize))
}

#[unsafe(no_mangle)]
extern "C" fn WTF__numberToPrecision(buf: *mut u8, number: f64, precision: u32) -> usize {
    put(buf, to_precision(number, precision as usize))
}

#[unsafe(no_mangle)]
extern "C" fn WTF__numberToExponential(buf: *mut u8, number: f64, fraction_digits: i32) -> usize {
    put(buf, to_exponential(number, usize::try_from(fraction_digits).ok()))
}

/// `text.normalize(form)` (0 NFC, 1 NFD, 2 NFKC, 3 NFKD) into `out`. Returns the length of the result, which is more
/// than `capacity` (and nothing written) if `out` is too small, or -1 for text that isn't valid UTF-16.
#[unsafe(no_mangle)]
unsafe extern "C" fn Bun__normalizeUTF16(form: u8, text: *const u16, length: usize, out: *mut u16, capacity: usize) -> i32 {
    use unicode_normalization::UnicodeNormalization;
    let text = if length == 0 { &[][..] } else { unsafe { core::slice::from_raw_parts(text, length) } };
    let Ok(text) = String::from_utf16(text) else {
        return -1;
    };
    let chars = text.chars();
    let normalized: String = match form {
        0 => chars.nfc().collect(),
        1 => chars.nfd().collect(),
        2 => chars.nfkc().collect(),
        _ => chars.nfkd().collect(),
    };
    let units: Vec<u16> = normalized.encode_utf16().collect();
    if units.len() <= capacity {
        unsafe { core::ptr::copy_nonoverlapping(units.as_ptr(), out, units.len()) };
    }
    i32::try_from(units.len()).unwrap_or(-1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_javascript() {
        assert_eq!(to_fixed(2.5, 0), "3");
        assert_eq!(to_fixed(-2.5, 0), "-3");
        assert_eq!(to_fixed(1.005, 2), "1.00");
        assert_eq!(to_fixed(0.000001, 2), "0.00");
        assert_eq!(to_fixed(-0.0, 2), "0.00");
        assert_eq!(to_fixed(123.456, 1), "123.5");
        assert_eq!(to_fixed(0.5, 0), "1");
        assert_eq!(to_fixed(9.99, 1), "10.0");
        assert_eq!(to_exponential(123456.0, Some(2)), "1.23e+5");
        assert_eq!(to_exponential(0.00015, None), "1.5e-4");
        assert_eq!(to_exponential(0.0, Some(2)), "0.00e+0");
        assert_eq!(to_exponential(9.99, Some(1)), "1.0e+1");
        assert_eq!(to_precision(123.456, 4), "123.5");
        assert_eq!(to_precision(0.000123, 2), "0.00012");
        assert_eq!(to_precision(1e21, 3), "1.00e+21");
        assert_eq!(to_precision(0.0, 3), "0.00");
        assert_eq!(to_precision(1e-7, 1), "1e-7");
        assert_eq!(to_precision(123.0, 2), "1.2e+2");
        assert_eq!(to_precision(99.99, 3), "100");
    }
}
