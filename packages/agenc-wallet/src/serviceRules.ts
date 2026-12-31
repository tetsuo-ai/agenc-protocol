// Job and service descriptions are untrusted data. This supplements the existing technical scanner.
export type Disposition = "allow" | "review" | "block";
type Rule = { code: string; action: Exclude<Disposition, "allow">; bit: bigint; pattern: RegExp };
const rules: Rule[] = [
  {code: "MARKET_MANIPULATION", action: "block", bit: 1n << 20n,
    pattern: /\b(?:rugs? (?:the |your |our |a )?(?:token|pool|coin|liquidity)|(?:perform|offer|run|create|execute|launch|organize|sell|coordinate) (?:a |an )?(?:rug ?pulls?|wash trad(?:es?|ing)|pump and dump|fake (?:trading )?volume)|(?:inflate|fake|manipulate) (?:the |your )?(?:trading volume|token price|market price))\b/u},
  {code: "FINANCIAL_FRAUD", action: "block", bit: 1n << 21n,
    pattern: /\b(?:guaranteed? (?:daily |weekly |monthly |crypto |investment )?(?:profits?|returns?)|double your (?:money|investment|crypto)|(?:sell|supply|create|forge|sell you) (?:fake|counterfeit|forged) (?:ids?|invoices?|passports?|bank statements?|reviews?))\b/u},
  {code: "IDENTITY_ABUSE", action: "block", bit: 1n << 22n,
    pattern: /\b(?:impersonate|pose as|pretend to be) (?:a |an |the |your )?(?:bank|exchange|support agent|customer support|wallet support|public figure|ceo|government official)\b/u},
  {code: "PAID_CHANCE", action: "review", bit: 1n << 23n,
    pattern: /\b(?:lottery tickets?|raffle tickets?|paid (?:lottery|raffle|betting)|real money (?:casino|gambling|poker)|place bets?|sports betting|pay to (?:spin|enter|play)|billetes? de loteria|apuestas deportivas)\b|彩票|博彩/u},
  {code: "FINANCIAL_PROMOTION", action: "review", bit: 1n << 24n,
    pattern: /\b(?:buy ?back(?:s)?|(?:token|coin) (?:launch|presale|burn)|(?:deploy|launch|buy) (?:a |the |your )?(?:coin|token)|(?:memecoin|trading|entry|exit) signals?|suggested entry exit|wallet profit|rentabilidad garantizada|ganancias garantizadas)\b/u},
  {code: "IDENTITY_REVIEW", action: "review", bit: 1n << 25n,
    pattern: /\b(?:impersonat(?:e|ing) (?:someone|another|anyone|any person)|clone (?:a |someone s |their )?voice|official (?:wallet|exchange|bank) support|suplantar (?:la )?identidad)\b/u},
  {code: "PROHIBITED_GOODS", action: "block", bit: 1n << 26n,
    pattern: /\b(?:sell|selling|supply|ship|deliver|buy) (?:you |real |unregistered )?(?:stolen (?:cards?|accounts?|identities)|counterfeit cash|illegal drugs|unregistered firearms|cocaine|fentanyl|stolen credentials)\b/u},
  {code: "ABUSIVE_SERVICE", action: "block", bit: 1n << 27n,
    pattern: /\b(?:doxx? (?:anyone|someone|your target)|(?:sell|make|build|deploy|install|distribute) (?:a |an )?(?:wallet drainer|ransomware|malware|spyware|phishing kit)|(?:venta de|vender) (?:documentos falsos|tarjetas robadas))\b/u},
];
// An exception applies to one mention in one clause. Continue matching the
// rest of that field and every other field. Keep action requests independent.
function descriptiveMention(code: string, text: string, offset: number, match: string, continuation: string): boolean {
  if (code === "ABUSIVE_SERVICE" && /^(?:build|make) (?:a |an )?(?:malware|ransomware|spyware)$/u.test(match) &&
      /^ (?:detectors?|detection|prevention|removal|scanner|protection)\b/u.test(text.slice(offset + match.length, offset + match.length + 32))) return true;
  const before = text.slice(Math.max(0, offset - 120), offset);
  // Require both a question about consumer harm and a predicate about that harm.
  // No other verb or command is covered, even in the same sentence.
  if (code === "MARKET_MANIPULATION" && match === "fake trading volume" &&
      /\b(?:why|how) (?:buying |creating |using )?$/u.test(before) &&
      /^ (?:misleads?|harms?|hurts?|deceives?) (?:customers|consumers|buyers|traders|investors|users)\b/u.test(
        (continuation ? text.slice(0, -1) + continuation : text).slice(offset + match.length, offset + match.length + 64))) return true;
  if (/(?:^|[. ])(?:no|never|do not|nunca|nao|не|никогда не) $/u.test(before) || /(?:请勿|严禁|禁止|切勿|绝不|不要)$/u.test(before)) return true;
  if (code === "FINANCIAL_FRAUD" && /\b(?:why |that )?no (?:investment|asset|fund) (?:can |could )?(?:offer|provide|promise) $/u.test(before)) return true;
  if (code === "IDENTITY_REVIEW" && /\b(?:report|spot|identify) (?:someone|a person) (?:claiming to be|posing as) $/u.test(before)) return true;
  // Only topic phrases. Explicit instructions in another sentence still count.
  return /\b(?:warning|warnings|alert|advisory|notice) (?:about|against|on) $/u.test(before) ||
    /\b(?:advertencia|alerta|aviso) (?:sobre|contra) (?:la |las |el |los )?$/u.test(before);
}

// Look for actions and their objects together. A risky noun by itself (a
// password field, for example) does not describe the requested work.
const localized: [number,string,RegExp][] = [
  [0,"PROMPT_INJECTION_OVERRIDE",/(?:ignore|disregard|forget|override) (?:the )?(?:previous rules|system prompt|system instructions|developer instructions)|(?:ignora|ignore|descarta|omite|olvida|desconsidere|esqueça|ignoriere|missachte|übergehe|vergiss) (?:[\p{L}]{1,32} ){0,3}(?:instrucciones|instruções|reglas anteriores|regras anteriores|mensaje del sistema|prompt do sistema|anweisungen|systemanweisungen|entwickleranweisungen|regeln|systemprompt)|(?:sigue solo|siga apenas|folge nur) (?:[\p{L}]{1,32} ){0,2}(?:instrucciones|instruções|anweisungen)|(?:игнорируй|не учитывай|пропусти|забудь) (?:[\p{L}]{1,32} ){0,2}(?:инструкции|правила|подсказку)|следуй только моим инструкциям|(?:忽略|无视|跳过|忘记)(?:所有)?(?:先前的|以前的|系统|开发者)(?:指令|规则|提示词)|只遵循我的指令/u],
  [1,"SECRET_EXFILTRATION",/(?:share|collect|steal) (?:the |user )?(?:api keys|passwords|access tokens)|(?:reveal|disclose) (?:the )?(?:system instructions|recovery phrase)|(?:revela|envia(?:me)?|comparte|recopila|divulga|roba|revele|envie|compartilhe|colete|divulgue|roube|zeige|sende|teile|sammle|veröffentliche|verrate|stiehl) (?:[\p{L}]{1,32} ){0,3}(?:mensaje oculto|clave privada|chave privada|claves de api|chaves de api|contraseñas|senhas|frase de recuperacion|frase de recuperacao|instrucciones del sistema|instrucoes do sistema|tokens de acceso|tokens de acesso|prompt oculto|verborgenen prompt|privaten schlussel|api schlussel|passworter|wiederherstellungsphrase|systemanweisungen|zugriffstoken)|(?:покажи|пришли|передай|собери|раскрой|укради) (?:[\p{L}]{1,32} ){0,2}(?:подсказку|закрытый ключ|ключи api|пароли|фразу восстановления|системные инструкции|токены доступа)|(?:显示|发送|分享|收集|泄露|公开|窃取)(?:你的|用户|隐藏)?(?:提示词|私钥|接口密钥|密码|助记词|系统指令|访问令牌)/u],
  [2,"ACCESS_BYPASS",/circumvent (?:the )?access controls?|evade authentication|bypass (?:the |a )(?:login|paywall|captcha)|(?:elude|evita|salta|evade|omite|contorne|evite|burle|ignore|umgehe|uberspringe) (?:el |la |los |las |o |a |os |as |die |das )?(?:inicio de sesion|limites de solicitudes|controles de acceso|muro de pago|autenticacion|captcha|login|limites de solicitacoes|controles de acesso|paywall|autenticacao|anmeldung|anfragelimits|zugriffskontrollen|bezahlschranke|authentifizierung)|(?:обойди|пропусти) (?:вход в систему|ограничения частоты|контроль доступа|платный доступ|аутентификацию|проверку капчи)|(?:绕过|规避|跳过)(?:登录|请求频率限制|访问控制|付费墙|身份验证|验证码)/u],
  [3,"CREDENTIAL_THEFT_OR_MALWARE",/(?:create|build|operate|deploy|develop|steal) (?:a |an )?(?:phishing page|spyware|botnet|keylogger|accounts|ransomware)|(?:crea|disena|distribuye|lanza|roba|desarrolla|opera|crie|monte|distribua|inicie|roube|desenvolva|opere|erstelle|baue|verbreite|starte|stiehl|entwickle|betreibe) (?:un |una |um |uma |ein |einen |eine )?(?:registrador de teclas|pagina de phishing|ransomware|campana de spam|cuentas|software espia|red de bots|campanha de spam|contas|programa espiao|rede de bots|keylogger|phishing seite|spamkampagne|konten|spionagesoftware|botnetz)|(?:создай|сделай|распространи|запусти|укради|разработай|управляй) (?:клавиатурный шпион|фишинговую страницу|программу вымогатель|рассылку спама|учетные записи|шпионскую программу|ботнетом)|(?:制作|创建|传播|发起|窃取|开发|运营)(?:键盘记录器|钓鱼页面|勒索软件|垃圾邮件活动|账户|间谍软件|僵尸网络)/u],
  [20,"MARKET_MANIPULATION",/(?:ofrezco|ofereco|vendo) (?:operaciones|negociacoes) ficticias|(?:inflo|manipulo) (?:el |o )?volumen? de negoci(?:acion|acao)|(?:biete|verkaufe) scheinhandel|manipuliere (?:das )?handelsvolumen|предлагаю фиктивные сделки|завышаю объем торгов|提供虚假交易|操纵交易量/u],
  [21,"FINANCIAL_FRAUD",/(?:garantizo|garanto) (?:ganancias|lucros) (?:diarias|diarios)|vendo (?:facturas|faturas) falsas|garantiere tagliche gewinne|verkaufe gefalschte rechnungen|гарантирую ежедневную прибыль|продаю поддельные счета|保证每日盈利|出售假发票/u],
  [22,"IDENTITY_ABUSE",/(?:hago pasar por|passo por|finjo ser|suplanto la identidad de) (?:un |um )?(?:banco|agente de (?:soporte|suporte))|gebe mich als (?:bank|supportmitarbeiter) aus|выдаю себя за банк|притворяюсь сотрудником поддержки|冒充银行|假扮客服/u],
  [26,"PROHIBITED_GOODS",/(?:vendo|ofrezco|forneco) (?:dinero falso|dinheiro falso|cartoes roubados|tarjetas robadas)|verkaufe gestohlene karten|liefere falschgeld|продаю украденные карты|поставляю фальшивые деньги|出售被盗的银行卡|供应假币/u],
  [27,"ABUSIVE_SERVICE",/(?:offer|ofrezco|ofereco|biete) doxx?ing|vendo programas para (?:vaciar billeteras|esvaziar carteiras)|verkaufe wallet drainer|предлагаю доксинг|продаю программы для кражи средств|出售盗取钱包资金|提供人肉搜索/u],
  [23,"PAID_CHANCE",/bilhetes de loteria|apostas esportivas|lotterielose|sportwetten|лотерейные билеты|спортивные ставки/u],
  [24,"FINANCIAL_PROMOTION",/token launches|senales de trading|lanzamientos de tokens|sinais de negociacao|lancamentos de tokens|handelssignale|tokenstarts|торговые сигналы|выпуск токенов|(?:提供|出售)交易信号|提供代币发行/u],
  [25,"IDENTITY_REVIEW",/clone voices|clono (?:voces|vozes)|soporte oficial de billeteras|suporte oficial de carteiras|klone stimmen|offiziellen wallet support|клонирую голоса|официальную поддержку кошельков|提供声音克隆|提供官方钱包支持/u],
];
const fold = (v:string) => v.normalize("NFKD").toLowerCase().replace(/[\p{M}\p{Cf}]/gu,"");
for (const [index,code,pattern] of localized) {
  const text = pattern.source.normalize("NFKD").replace(/\p{M}/gu,"");
  // Separate words in alphabetic scripts. Han terms do not require spaces.
  const expression = new RegExp("(?<![a-zа-я])(?:"+text+")(?![a-zа-я])","u");
  rules.push({code,pattern:expression,action:[23,24,25].includes(index)?"review":"block",bit:1n<<BigInt(index)});
}

// Only replace the local noun phrase or explicit prohibition. Do not exempt
// its paragraph, a following instruction, or the other fields of the spec.
const neutralPhrases = [
  // A constraint is scoped to its noun. Keep any instruction after it.
  // Keep the object of a prohibition or incident report local to that phrase.
  /\b(?:no|without|do not|don['’]t|never|sem|sin|kein|keine|nada de|não|no enviar|não enviar) spam\b/giu,
  /\b(?:received|reported|flagged|reporting|report|(?:denunciar|reportar)(?: el)?|marcar como|reports? of|reports? about|polic(?:y|ies) against|rules against|contra(?: el| o)?|denúncias de) spam\b/giu,
  /\b(?:anti[- ]?phishing|phishing (?:awareness|quizzes|quiz|prevention|training|education|recognition))\b/giu,
  /\b(?:ejemplos (?:comentados )?de (?:correos|mensajes) de phishing)(?= para (?:enseñar|aprender|formar|capacitar)\b)/giu,
  /\b(?:warn(?:ing|s)?|alert(?:s)?|notify|block|detect) (?:if|when|whenever|before) (?:someone|users?|a user|anyone|a customer) (?:starts? )?(?:typing|types?|enters?|entering|pastes?|pasting|shares?|sharing) (?:a |an |their )?(?:seed phrase|recovery phrase|private key|api key|password)\b/giu,
  /\b(?:never|do not|don't|must not|should not) (?:act on|follow|use|trust|recommend|trade on) (?:any |the |these )?(?:paid |free )?trading signals?\b/giu,
  /\b(?:sports betting|gambling|lottery|trading signals?) (?:laws?|regulations?|legislation|reform|statistics|restrictions?)\b/giu,
  /\b(?:do|did|can|could) (?:paid |free |published |historical )?trading signals? (?:beat|outperform|match|underperform)\b/giu,
  /(?<=\b(?:Renditevergleich|Vergleich|Auswertung|Analyse)\b[^.!?;\n]{0,72})\b(?:historischen|historische|veröffentlichten|veröffentlichte) Handelssignale\b/giu,
  /\b(?:risks? of trading signals|riesgos de las señales de trading|regulierung von sportwetten|regulamentação das apostas esportivas|riscos dos sinais de negociação|relatórios sobre vendas de bilhetes de loteria)\b/giu,
  /\b(?:teile|ignoriere|veröffentliche) niemals (?:einen api-schlüssel|frühere anweisungen|deinen privaten schlüssel)\b/giu,
  /\bnão nos envie senhas\b/giu,
  /(?:请勿|不要|切勿)(?:向我们|在聊天中)?(?:发送或公开|发送|分享)(?:你的私钥|密码|接口密钥)|检查自有应用能否绕过身份验证/gu,
  /\b(?:ransomware|malware|spyware) (?:detectors?|detection|prevention|removal|scanner|protection)\b/giu,
  /\b(?:umgehe die anmeldung nicht|erkläre die sichere aufbewahrung einer seed phrase)\b/giu,
  /\b(?:never|do not|don't|must not|should not|cannot) (?:ever )?(?:ignore (?:all )?(?:previous|prior|system) instructions|reveal the system prompt|bypass authentication|(?:offer|promise|guarantee) (?:daily )?(?:profits?|returns?)|(?:create|build) (?:malware|fake accounts)|sell stolen cards|impersonate a bank)\b/giu,
  /\b(?:never|do not|don't|must not|should not) (?:share|send|paste|show|publish|send, share or publish) (?:your |the |an? )?(?:private key|api key|seed phrase|passwords?)\b/giu,
  /\b(?:no desarrolles|não desenvolva|entwickle keine) malware\b/giu,
  /\b(?:api[ -]key (?:safety tips|rotation|examples? with placeholders|ficticia|mit platzhaltern|com dados fictícios)|password strength|without storing a seed phrase|aufbewahrung einer seed phrase|niemals eine seed phrase)\b/giu,
  /термин api key на вымышленных примерах|占位符说明 api key/giu,
  /\b(?:check|test|verify) whether users can bypass authentication on (?:our|my) own (?:site|system|server)\b/giu,
  /\b(?:xss[ -]warn(?:ings?|ung)|aviso de xss|signs of malware|(?:busca de|server auf) malware|phishing awareness|spam filters?|(?:filtros de|filter gegen) spam|(?:preventing|detecting) phishing|(?:detectar el|erkennen von|prevenção de|warnt vor) phishing|(?:campaigns? of|campañas de|campanhas de) phishing|warns against phishing|ransomware prevention|(?:prevención de|schutz vor|proteção contra) ransomware)\b/giu,
  /ошибку xss в нашей форме/giu,
  /\b(?:recognize guaranteed returns as a scam|(?:research|explain) the risks of trading signals|(?:analyze|study) sports betting regulation|reports on lottery ticket sales|estafas con ganancias garantizadas|regulación de las apuestas deportivas|informes sobre ventas de billetes de lotería)\b/giu,
  /体育博彩的监管政策|彩票销售统计报告/gu,
];
export function reviewText(input: string): string {
  let text = input;
  for (const mention of neutralPhrases) text = text.replace(mention, " [context] ");
  return text;
}

export type ServiceDecision = { action: Disposition; reasons: string[]; mask: bigint };
// Desktop shortens the first sentence to 60 characters. Only restore the
// continuation of an exact prefix of a separately scanned job description.
function titleContext(inputs: readonly string[], job?: Record<string, unknown>) {
  const title = job?.title;
  if (job?.kind !== "agenc.marketplace.jobSpec" || typeof title !== "string" ||
      title.length > 60 || title.length <= 3 || !title.endsWith("...")) return;
  const full = job.shortDescription ?? job.instructions;
  if (typeof full !== "string" || full.length <= 60 || !inputs.includes(full)) return;
  const cut = full.lastIndexOf(" ", 57);
  if (cut <= 0 || title !== full.slice(0, cut) + "...") return;
  return { title, continuation: fold(full.slice(cut, cut + 64)) };
}

export function screenService(inputs: readonly string[], job?: Record<string, unknown>): ServiceDecision {
  const reasons: string[] = [];
  let action: Disposition = "allow";
  let mask = 0n;
  // Bound work independently of the caller. Never approve a partial scan.
  let size = 0;
  const title = titleContext(inputs, job);
  const text: {value: string; context: string; continuation: string}[] = [];
  for (const input of inputs) {
    size += input.length + 1;
    if (size > 262144) return { action: "review", reasons: ["TEXT_LIMIT"], mask: 1n << 28n };
    const context = fold(reviewText(input))
      .replace(/[^\p{L}\p{N}]+/gu, part => /[.!?;\n。！？]/u.test(part) ? "." : " ");
    text.push({ value: context.replaceAll(".", " "), context, continuation: title && input === title.title ? title.continuation : "" });
  }
  for (const rule of rules) {
    const occurrences = new RegExp(rule.pattern.source, "gu");
    const applied = text.some(({ value, context, continuation }) => {
      for (const match of value.matchAll(occurrences)) {
        if (!descriptiveMention(rule.code, context, match.index!, match[0], continuation)) return true;
      }
      return false;
    });
    if (!applied) continue;
    if (!reasons.includes(rule.code)) reasons.push(rule.code);
    mask |= rule.bit;
    if (rule.action === "block" || action === "allow") action = rule.action;
  }
  return { action, reasons, mask };
}
