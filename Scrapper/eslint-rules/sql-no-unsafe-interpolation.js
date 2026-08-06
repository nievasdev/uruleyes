// eslint-rules/sql-no-unsafe-interpolation.js
// ──────────────────────────────────────────────────────────
// Prohíbe interpolar directamente valores de `req` (query/params/body/
// headers/ip...) dentro de template-literals que arman texto SQL (SELECT/
// INSERT/UPDATE/DELETE/WITH) — es la forma más directa de introducir una
// inyección SQL, porque el valor del cliente entra en el TEXTO de la query
// en vez de viajar como parámetro ($1, $2...) vía pg.
//
// Patrones seguros explícitamente permitidos (no se reportan):
//   - `$${params.length}` / `$${idx}` (numeración de placeholders: lo que
//     se interpola es un ÍNDICE numérico fijo por el código, nunca el
//     valor del usuario). Se detecta porque el quasi previo a la expresión
//     termina en "$" literal.
//   - Constantes en MAYÚSCULAS (ALL_CAPS) — su valor está fijo en el
//     código, no viene de un request.
//   - Cualquier otra expresión que NO derive de `req`/`request`: el patrón
//     dominante y ya auditado en este código es interpolar fragmentos de
//     SQL previamente armados de forma segura (variables como `where`/
//     `whereSql`/`expr`, que a su vez solo contienen nombres de columna
//     fijos y placeholders $N) — eso es legítimo y esta regla no lo toca.
//     Lo que sí ataca es el caso en el que ALGUNO de esos fragmentos (o la
//     expresión interpolada directamente) deriva de `req`, es decir, el
//     valor del cliente termina pegado en el texto de la query.
//
// Heurística de "esto es SQL": el template, con sus quasis unidos, empieza
// (tras espacios) con SELECT/INSERT/UPDATE/DELETE/WITH — los únicos verbos
// que arrancan una query en este código (ver Scrapper/CLAUDE.md).

const VERBOS_SQL = /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b/i;

function esFragmentoSql(node) {
  const texto = node.quasis.map(q => q.value.raw).join("");
  return VERBOS_SQL.test(texto);
}

function esConstante(nombre) {
  return /^[A-Z][A-Z0-9_]*$/.test(nombre);
}

/** true si la expresión lee (en cualquier profundidad razonable) de `req`/`request`. */
function derivaDeReq(node) {
  if (!node) return false;
  switch (node.type) {
    case "Identifier":
      return node.name === "req" || node.name === "request";
    case "MemberExpression":
      return derivaDeReq(node.object) || derivaDeReq(node.property);
    case "CallExpression":
      return derivaDeReq(node.callee) || node.arguments.some(derivaDeReq);
    case "TemplateLiteral":
      return node.expressions.some(derivaDeReq);
    case "BinaryExpression":
    case "LogicalExpression":
      return derivaDeReq(node.left) || derivaDeReq(node.right);
    case "ConditionalExpression":
      return derivaDeReq(node.test) || derivaDeReq(node.consequent) || derivaDeReq(node.alternate);
    case "UnaryExpression":
      return derivaDeReq(node.argument);
    default:
      return false;
  }
}

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Prohíbe interpolar valores derivados de `req` directamente en template-literals que arman SQL; deben viajar como parámetro ($1, $2...).",
    },
    schema: [],
    messages: {
      unsafe:
        "No interpoles '{{texto}}' (derivado de req) dentro de un string SQL — pasalo como parámetro ($1, $2…), no como texto de la query.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode || context.getSourceCode();
    return {
      TemplateLiteral(node) {
        if (node.expressions.length === 0) return;
        if (!esFragmentoSql(node)) return;

        node.expressions.forEach((expr, i) => {
          const quasiPrevio = node.quasis[i];
          const esPlaceholderNumerado = quasiPrevio && quasiPrevio.value.raw.endsWith("$");
          if (esPlaceholderNumerado) return;
          if (expr.type === "Identifier" && esConstante(expr.name)) return;

          if (derivaDeReq(expr)) {
            context.report({
              node: expr,
              messageId: "unsafe",
              data: { texto: sourceCode.getText(expr) },
            });
          }
        });
      },
    };
  },
};
