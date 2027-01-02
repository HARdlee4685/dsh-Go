// Secrets in what was said, masked before it leaves the host that holds it or reaches another agent's
// model. Only known shapes are caught: a password written as a plain word stays. Mask before cutting
// and before matching, or half a key passes and a search can tell whether a secret is there.
// The text is anybody's: what may repeat before a match is decided has a bound, so that time stays linear.
export const MASKED = '[masked]';

const SPACE = String.raw`[^\S\n]{0,40}`;
const NAMES = 'pass(?:word|wd|phrase)|_pass|pwd|secret|token|(?:api|access|private|secret|auth|encryption|signing)[ _-]?key|credentials?';
const ZH = '密码|口令|密钥|私钥|令牌|验证码';
// JSON within JSON has its quotes escaped: it ends at one escaped as often as the first, those within it are more often. A quote that is not closed was cut off: all after it counts.
const VALUE = String.raw`(?:(?<open>\\{1,8}["'])(?:[^\\\n]|(?<!\\)(?!\k<open>)\\+["']?)*(?:\k<open>)?|"(?:\\.|[^"\\\n])+"?|'(?:\\.|[^'\\\n])+'?|${'`'}[^${'`'}\n]+${'`'}?|[^\s"'${'`'},;，；。]{4,})`;
/** What ends a name and begins its value, also with the name in quotes or in bold. */
const SET = String.raw`[\\"'${'`'}*_]{0,8}\s{0,40}(?:is\s{0,8})?(?:=>|[:=：])[*_]{0,4}\s{0,40}`;
const RULES = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g, MASKED],
  [/\beyJ[\w-]{6,1000}\.[\w-]{6,}(?:\.[\w-]*)?/g, MASKED],
  [/\b(?:sk|rk|pk)[-_][\w-]{12,}/g, MASKED],
  [/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|hf_|dop_v1_|xox[abeoprs]-|xapp-|ya29\.|AIza)[\w.-]{10,}/g, MASKED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASKED],
  [/(?<!\d)\d{6,12}:AA[\w-]{30,}/g, MASKED], // a Telegram bot
  [/\b(Bearer|Basic)\s{1,8}[\w.~+/=-]{8,}/gi, `$1 ${MASKED}`],
  [/(authorization\\{0,8}["']?\s{0,8}[:=]\s{0,8}\\{0,8}["']?(?:[\w-]{1,20} {1,8})?)[^\s"'\\,;]{4,}/gi, `$1${MASKED}`],
  [/(cookie\\{0,8}["']?\s{0,8}[:=]\s{0,8}\\{0,8}["']?)[\w.-]{1,100}=[^\n"']+/gi, `$1${MASKED}`],
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{0,300}:)[^\s/]+(?=@)/gi, `$1${MASKED}`],
  [new RegExp(String.raw`(\bsshpass\s{1,8}-p\s{0,8})${VALUE}`, 'g'), `$1${MASKED}`],
  [/(\bcurl\b[^\n]{0,300}?\s(?:-[a-zA-Z]{0,8}u|--user)[\s=]{0,8}["']?[^\s:"']{1,100}:)[^\s"']+/g, `$1${MASKED}`],
  [new RegExp(String.raw`(--(?:${NAMES})[ =]{1,8})${VALUE}`, 'gi'), `$1${MASKED}`],
  [/((?:账号|帐号|用户名)[/和、]?密码\s{0,8}[:：是]?\s{0,8}[\w.@-]{1,100}[\s/|]{1,8})[!-~]{4,}/g, `$1${MASKED}`],
  // A number of tokens is no token.
  [new RegExp(String.raw`((?:${NAMES}|${ZH})s?${SET})(${VALUE})`, 'gi'), (all, name, value) => (/tokens?[^a-z]*$/i.test(name.slice(-100)) && /^\d+$/.test(value) ? all : `${name}${MASKED}`)],
  [/\b(pass(?:word|wd|phrase)\s{1,8}is\s{1,8})\S{4,}/gi, `$1${MASKED}`],
  [new RegExp(String.raw`((?:${ZH})${SPACE}(?:是|为|(?:改成|改为|设成|设为|换成)了?)${SPACE}[*${'`'}"']{0,4})[!-~]{4,}`, 'g'), `$1${MASKED}`],
  // Only a space between: what follows has to look like a secret.
  [new RegExp(String.raw`((?:${ZH})${SPACE})(?=[!-~]{0,64}[\d!@#$%^&])[!-~]{4,}`, 'g'), `$1${MASKED}`],
  [/\b((?:password|passwd|pwd|passphrase|token|api[ _-]?key)[^\S\n]{1,8})(?=[!-~]{0,64}\d)(?=[!-~]{0,64}[a-z])[\w!@#$%^&*+=-]{8,}(?![^\s,;，。])/gi, `$1${MASKED}`],
];

export const mask = text => RULES.reduce((masked, [shape, by]) => masked.replace(shape, by), String(text));
