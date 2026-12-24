//! Kleine Formelsprache. Sie kennt nur Zahlen: keine Schleifen, keine Ein- und
//! Ausgabe, kein Speicherzugriff. Deshalb darf der Server Formeln auswerten,
//! die ein Sprachmodell oder ein Nutzer geschrieben hat.

/// Höchstzahl der benannten Zwischenwerte.
pub const MAX_LETS: usize = 40;
const MAX_NODES: usize = 3000;
const MAX_DEPTH: usize = 60;
const MAX_SOURCE: usize = 4000;

/// x, y, z, t und danach die benannten Zwischenwerte.
pub type Slots = [f64; 4 + MAX_LETS];

#[derive(Clone, Copy)]
enum Op { Add, Sub, Mul, Div, Rem, Pow, Lt, Le, Gt, Ge, Eq, Ne, And, Or, Min, Max, Atan2, Hypot }

enum Node {
    Num(f64),
    Var(usize),
    Neg(Box<Node>),
    Not(Box<Node>),
    Fun(fn(f64) -> f64, Box<Node>),
    Bin(Op, Box<Node>, Box<Node>),
    If(Box<Node>, Box<Node>, Box<Node>),
}

pub struct Expr(Node);

impl Expr {
    pub fn eval(&self, s: &Slots) -> f64 {
        eval(&self.0, s)
    }
}

fn eval(n: &Node, s: &Slots) -> f64 {
    let bit = |b: bool| f64::from(u8::from(b));
    match n {
        Node::Num(v) => *v,
        Node::Var(i) => s[*i],
        Node::Neg(a) => -eval(a, s),
        Node::Not(a) => bit(eval(a, s) == 0.0),
        Node::Fun(f, a) => f(eval(a, s)),
        Node::If(c, a, b) => eval(if eval(c, s) != 0.0 { a } else { b }, s),
        Node::Bin(Op::And, a, b) => bit(eval(a, s) != 0.0 && eval(b, s) != 0.0),
        Node::Bin(Op::Or, a, b) => bit(eval(a, s) != 0.0 || eval(b, s) != 0.0),
        Node::Bin(op, a, b) => {
            let (a, b) = (eval(a, s), eval(b, s));
            match op {
                Op::Add => a + b,
                Op::Sub => a - b,
                Op::Mul => a * b,
                Op::Div => a / b,
                Op::Rem => a.rem_euclid(b),
                Op::Pow => a.powf(b),
                Op::Lt => bit(a < b),
                Op::Le => bit(a <= b),
                Op::Gt => bit(a > b),
                Op::Ge => bit(a >= b),
                Op::Eq => bit(a == b),
                Op::Ne => bit(a != b),
                Op::Min => a.min(b),
                Op::Max => a.max(b),
                Op::Atan2 => a.atan2(b),
                Op::Hypot => a.hypot(b),
                Op::And | Op::Or => unreachable!("oben behandelt"),
            }
        }
    }
}

fn unary(name: &str) -> Option<fn(f64) -> f64> {
    Some(match name {
        "sin" => f64::sin,
        "cos" => f64::cos,
        "tan" => f64::tan,
        "asin" => f64::asin,
        "acos" => f64::acos,
        "atan" => f64::atan,
        "sqrt" => f64::sqrt,
        "abs" => f64::abs,
        "floor" => f64::floor,
        "ceil" => f64::ceil,
        "round" => f64::round,
        "exp" => f64::exp,
        "ln" => f64::ln,
        "sign" => f64::signum,
        _ => return None,
    })
}
const OTHER: [&str; 7] = ["min", "max", "atan2", "hypot", "mod", "pow", "if"];

/// Darf dieser Name für einen Zwischenwert verwendet werden?
pub fn valid_name(name: &str) -> bool {
    let mut c = name.chars();
    c.next().is_some_and(|c| c.is_ascii_alphabetic())
        && name.len() <= 30
        && c.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && unary(name).is_none()
        && !OTHER.contains(&name)
        && !["x", "y", "z", "t", "pi"].contains(&name)
}

/// `lets` sind die Namen der Zwischenwerte, die vor dieser Formel feststehen.
pub fn parse(source: &str, lets: &[String]) -> Result<Expr, String> {
    if source.len() > MAX_SOURCE {
        return Err(format!("Formel ist länger als {MAX_SOURCE} Zeichen"));
    }
    let mut p = Parser { src: source.as_bytes(), pos: 0, nodes: 0, depth: 0, lets };
    let node = p.ternary()?;
    p.space();
    if p.pos < p.src.len() {
        return Err(p.fail("unerwartetes Zeichen"));
    }
    Ok(Expr(node))
}

struct Parser<'a> {
    src: &'a [u8],
    pos: usize,
    nodes: usize,
    depth: usize,
    lets: &'a [String],
}
type Res = Result<Node, String>;

/// Zweistellige Operatoren, schwächste Bindung zuerst. Längere stehen vorn.
const LEVELS: [&[(&str, Op)]; 5] = [
    &[("||", Op::Or)],
    &[("&&", Op::And)],
    &[("<=", Op::Le), (">=", Op::Ge), ("==", Op::Eq), ("!=", Op::Ne), ("<", Op::Lt), (">", Op::Gt)],
    &[("+", Op::Add), ("-", Op::Sub)],
    &[("*", Op::Mul), ("/", Op::Div), ("%", Op::Rem)],
];

impl Parser<'_> {
    fn fail(&self, what: &str) -> String {
        let rest = String::from_utf8_lossy(&self.src[self.pos..]);
        let near: String = rest.chars().take(20).collect();
        format!("{what} an Stelle {} („{near}“)", self.pos + 1)
    }
    fn space(&mut self) {
        while self.src.get(self.pos).is_some_and(u8::is_ascii_whitespace) {
            self.pos += 1;
        }
    }
    fn eat(&mut self, token: &str) -> bool {
        self.space();
        let hit = self.src[self.pos..].starts_with(token.as_bytes());
        if hit {
            self.pos += token.len();
        }
        hit
    }
    fn expect(&mut self, token: &str) -> Result<(), String> {
        if self.eat(token) { Ok(()) } else { Err(self.fail(&format!("„{token}“ erwartet"))) }
    }
    fn count(&mut self, n: Node) -> Res {
        self.nodes += 1;
        if self.nodes > MAX_NODES { Err("Formel ist zu umfangreich".into()) } else { Ok(n) }
    }
    fn bin(&mut self, op: Op, a: Node, b: Node) -> Res {
        self.count(Node::Bin(op, Box::new(a), Box::new(b)))
    }
    /// Jede Schachtelung läuft hier durch und ist damit begrenzt.
    fn ternary(&mut self) -> Res {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("Formel ist zu tief geschachtelt".into());
        }
        let c = self.level(0)?;
        let node = if self.eat("?") {
            let a = self.ternary()?;
            self.expect(":")?;
            let b = self.ternary()?;
            self.count(Node::If(Box::new(c), Box::new(a), Box::new(b)))?
        } else {
            c
        };
        self.depth -= 1;
        Ok(node)
    }
    fn level(&mut self, i: usize) -> Res {
        let Some(ops) = LEVELS.get(i) else { return self.prefix() };
        let mut a = self.level(i + 1)?;
        'next: loop {
            for (token, op) in *ops {
                if self.eat(token) {
                    let b = self.level(i + 1)?;
                    a = self.bin(*op, a, b)?;
                    continue 'next;
                }
            }
            return Ok(a);
        }
    }
    fn prefix(&mut self) -> Res {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            return Err("Formel ist zu tief geschachtelt".into());
        }
        let node = if self.eat("-") {
            let a = self.prefix()?;
            self.count(Node::Neg(Box::new(a)))?
        } else if self.eat("!") {
            let a = self.prefix()?;
            self.count(Node::Not(Box::new(a)))?
        } else {
            let a = self.atom()?;
            // -x^2 ist -(x^2), 2^-1 und 2^3^2 = 2^(3^2) gehen auch.
            if self.eat("^") || self.eat("**") {
                let b = self.prefix()?;
                self.bin(Op::Pow, a, b)?
            } else {
                a
            }
        };
        self.depth -= 1;
        Ok(node)
    }
    fn atom(&mut self) -> Res {
        if self.eat("(") {
            let a = self.ternary()?;
            self.expect(")")?;
            return Ok(a);
        }
        let start = self.pos;
        let first = self.src.get(start).copied().unwrap_or(0);
        if first.is_ascii_digit() || first == b'.' {
            while let Some(c) = self.src.get(self.pos) {
                let exponent_sign = matches!(c, b'+' | b'-') && matches!(self.src[self.pos - 1], b'e' | b'E');
                if !(c.is_ascii_digit() || matches!(c, b'.' | b'e' | b'E') || exponent_sign && self.pos > start) {
                    break;
                }
                self.pos += 1;
            }
            let text = std::str::from_utf8(&self.src[start..self.pos]).unwrap_or("");
            let Ok(v) = text.parse() else {
                self.pos = start;
                return Err(self.fail("ungültige Zahl"));
            };
            return self.count(Node::Num(v));
        }
        while self.src.get(self.pos).is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_') {
            self.pos += 1;
        }
        let name = std::str::from_utf8(&self.src[start..self.pos]).unwrap_or("").to_string();
        if name.is_empty() {
            return Err(self.fail("Wert erwartet"));
        }
        if self.eat("(") {
            return self.call(&name);
        }
        let slot = match name.as_str() {
            "pi" => return self.count(Node::Num(std::f64::consts::PI)),
            "x" => 0,
            "y" => 1,
            "z" => 2,
            "t" => 3,
            _ => match self.lets.iter().position(|l| *l == name) {
                Some(i) => 4 + i,
                None => return Err(format!("unbekannter Name „{name}“; Zwischenwerte müssen vor ihrer Verwendung stehen")),
            },
        };
        self.count(Node::Var(slot))
    }
    fn call(&mut self, name: &str) -> Res {
        let mut args = vec![self.ternary()?];
        while self.eat(",") {
            args.push(self.ternary()?);
        }
        self.expect(")")?;
        if let Some(f) = unary(name) {
            let [a] = <[Node; 1]>::try_from(args).map_err(|_| format!("{name} braucht einen Wert"))?;
            return self.count(Node::Fun(f, Box::new(a)));
        }
        let op = match name {
            "min" => Op::Min,
            "max" => Op::Max,
            "hypot" => Op::Hypot,
            "atan2" => Op::Atan2,
            "mod" => Op::Rem,
            "pow" => Op::Pow,
            "if" => {
                let [c, a, b] = <[Node; 3]>::try_from(args).map_err(|_| "if braucht drei Werte: if(Bedingung, dann, sonst)".to_string())?;
                return self.count(Node::If(Box::new(c), Box::new(a), Box::new(b)));
            }
            _ => return Err(format!("unbekannte Funktion „{name}“")),
        };
        let n = args.len();
        let many = matches!(op, Op::Min | Op::Max | Op::Hypot);
        if n < 2 || (n > 2 && !many) {
            return Err(format!("{name} braucht {} Werte", if many { "mindestens zwei" } else { "zwei" }));
        }
        let mut rest = args.into_iter();
        let mut a = rest.next().expect("mindestens zwei Werte");
        for b in rest {
            a = self.bin(op, a, b)?;
        }
        Ok(a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(source: &str) -> f64 {
        let mut s = [0.0; 4 + MAX_LETS];
        s[..5].copy_from_slice(&[3.0, 4.0, 5.0, 2.0, 7.0]);
        parse(source, &["r".to_string()]).unwrap().eval(&s)
    }

    #[test]
    fn arithmetic() {
        for (source, want) in [
            ("1+2*3", 7.0), ("10-3-2", 5.0), ("-x^2", -9.0), ("2^3^2", 512.0), ("2^-1", 0.5), ("2**3", 8.0),
            ("(1+2)*3", 9.0), ("-7 % 3", 2.0), ("hypot(x, y)", 5.0), ("min(3, 1, 2)", 1.0), ("r*t", 14.0),
            ("x<y && !(z<y)", 1.0), ("x>y || z==5", 1.0), ("x>y ? 1 : z>y ? 2 : 3", 2.0), ("if(x<=3, 8, 9)", 8.0),
            ("1.5e-1*10", 1.5), ("cos(pi)", -1.0), ("1e3", 1000.0),
        ] {
            assert!((value(source) - want).abs() < 1e-12, "{source} = {}", value(source));
        }
    }

    #[test]
    fn rejects_everything_else() {
        let deep = "(".repeat(5000);
        let minus = "-".repeat(3999) + "1";
        let long = vec!["1"; 2000].join("+");
        for source in ["", "1+", "foo", "foo(1)", "sin(1,2)", "atan2(1)", "1;2", "x=1", "\"a\"", "1 2", "min(1)", "1..2", "ä", "1e", &deep, &minus, &(long + "+1+1+1")] {
            assert!(parse(source, &[]).is_err(), "{source}");
        }
        assert!(!valid_name("sin") && !valid_name("x") && !valid_name("1a") && !valid_name("a b") && valid_name("r_1"));
    }
}
