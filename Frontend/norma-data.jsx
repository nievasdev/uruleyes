// norma-data.jsx — modelo de versiones de una norma + diff por palabras.
// Cada norma tiene un arreglo de "versiones" en orden cronológico (más antigua
// primero). Cada versión = snapshot completo de artículos en ese momento.
// El texto vigente es el último snapshot. Los anteriores se reconstruyen.

/* ---------- Artículos de la Ley 19.978 (Trabajo a distancia) ---------- */
const A_ORIG = [
  { num: 'Art. 1', title: 'Objeto', text: 'La presente ley regula el régimen de trabajo a distancia o teletrabajo en el ámbito de las relaciones laborales reguladas por el derecho privado.' },
  { num: 'Art. 2', title: 'Definición', text: 'Se entiende por teletrabajo la prestación del trabajo, total o parcial, fuera del ámbito físico de la empresa, mediante la utilización de tecnologías de la información y la comunicación.' },
  { num: 'Art. 3', title: 'Carácter voluntario', text: 'El teletrabajo es voluntario para el trabajador y para el empleador, y se acuerda por escrito al inicio o durante la relación laboral.' },
  { num: 'Art. 4', title: 'Reversibilidad', text: 'Las partes pueden acordar el retorno a la modalidad presencial. El trabajador que pasó a teletrabajar conserva el derecho a reintegrarse al régimen anterior en las condiciones que se pacten.' },
  { num: 'Art. 5', title: 'Jornada y registro', text: 'La jornada del teletrabajador se sujeta a los límites legales de tiempo de trabajo y descanso. El registro de asistencia se realiza por medios idóneos acordados entre las partes.' },
  { num: 'Art. 6', title: 'Derecho a la desconexión', text: 'El trabajador tiene derecho a no ser contactado y a desconectarse de los dispositivos fuera de su jornada, sin que ello genere consecuencia alguna.' },
  { num: 'Art. 7', title: 'Seguridad y salud', text: 'El empleador adopta las medidas de prevención en materia de seguridad e higiene aplicables a la modalidad de teletrabajo.' },
  { num: 'Art. 8', title: 'Igualdad de derechos', text: 'El teletrabajador goza de los mismos derechos individuales y colectivos que el resto de los trabajadores de la empresa.' },
  { num: 'Art. 9', title: 'Disposiciones finales', text: 'El Poder Ejecutivo reglamentará la presente ley dentro de los noventa días de su promulgación.' },
];

// v1: Ley 20.140 agrega el art. 9 bis
const A_V1 = [
  ...A_ORIG.map(a => ({ ...a })),
  { num: 'Art. 9 bis', title: 'Capacitación digital', text: 'El empleador facilita la capacitación necesaria para el uso adecuado de las herramientas digitales involucradas en el teletrabajo.' },
];

// v2 (vigente): Decreto 86/025 modifica arts. 3 y 7
const A_V2 = A_V1.map(a => {
  if (a.num === 'Art. 3') return { ...a, text: a.text + ' El empleador provee los equipos e insumos necesarios para la prestación a distancia.' };
  if (a.num === 'Art. 7') return { ...a, text: a.text + ' y reembolsa los gastos en que el trabajador incurra como consecuencia directa de la prestación a distancia.' };
  return { ...a };
});

const NORMA_MODIFICADA = {
  id: 'l-19978',
  estado: 'modificada',
  area: 'Derecho laboral',
  tipo: 'Ley', numero: 'N° 19.978', fecha: '20 ago 2021', organo: 'Poder Legislativo',
  titulo: 'Trabajo a distancia — marco general',
  resumen: 'Define el teletrabajo, lo establece como voluntario y reversible, y reconoce el derecho a la desconexión fuera del horario pactado. Decretos y leyes posteriores sumaron la provisión de equipos, el reembolso de gastos y la capacitación digital.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2021-08-20', dateLabel: '20 ago 2021', kind: 'original',
      label: 'Texto original', articles: A_ORIG,
    },
    {
      id: 'v1', date: '2023-06-05', dateLabel: '05 jun 2023', kind: 'mod',
      label: 'Ley 20.140', normaId: 'l-20140', tipoNorma: 'Ley',
      change: 'Agregó el art. 9 bis sobre capacitación digital.',
      changed: [{ art: 'Art. 9 bis', type: 'agregado' }],
      articles: A_V1,
    },
    {
      id: 'v2', date: '2025-03-12', dateLabel: '12 mar 2025', kind: 'mod', current: true,
      label: 'Decreto 86/025', normaId: 'd-86-025', tipoNorma: 'Decreto',
      change: 'Modificó los arts. 3 y 7: provisión de equipos y reembolso de gastos de la modalidad a distancia.',
      changed: [{ art: 'Art. 3', type: 'modificado' }, { art: 'Art. 7', type: 'modificado' }],
      articles: A_V2,
    },
  ],
  referencias: [
    { tipo: 'Decreto', numero: 'N° 137/021', fecha: '04 may 2021', titulo: 'Registro de modalidades de trabajo ante el MTSS', normaId: 'd-137-021', nota: 'La menciona al regular el registro de la modalidad. No altera su texto.' },
    { tipo: 'Ley', numero: 'N° 19.196', fecha: '25 mar 2014', titulo: 'Responsabilidad penal del empleador', normaId: null, nota: 'La cita en materia de seguridad e higiene. No altera su texto.' },
  ],
};

/* ---------- Estado: sin cambios ---------- */
const NORMA_SINCAMBIOS = {
  id: 'd-500-991',
  estado: 'vigente',
  area: 'Derecho administrativo',
  tipo: 'Decreto', numero: 'N° 500/991', fecha: '27 sep 1991', organo: 'Poder Ejecutivo',
  titulo: 'Procedimiento administrativo común',
  resumen: 'Fija las reglas del procedimiento ante la Administración: vista de las actuaciones, plazos, notificaciones y recursos administrativos. Se mantiene vigente sin modificaciones a su texto.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '1991-09-27', dateLabel: '27 sep 1991', kind: 'original', current: true,
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Ámbito', text: 'Las disposiciones de este decreto rigen el procedimiento administrativo común ante los órganos de la Administración Central.' },
        { num: 'Art. 2', title: 'Principios', text: 'El procedimiento se ajusta a los principios de imparcialidad, celeridad, debido proceso y contradicción.' },
        { num: 'Art. 3', title: 'Vista de las actuaciones', text: 'Se confiere vista al interesado antes de dictar resolución cuando esta pueda causarle perjuicio o afectar sus derechos.' },
        { num: 'Art. 4', title: 'Recursos', text: 'Contra el acto administrativo proceden los recursos de revocación y jerárquico en los plazos y formas previstos.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Decreto', numero: 'N° 420/007', fecha: '07 nov 2007', titulo: 'Notificaciones electrónicas en la Administración', normaId: null, nota: 'Lo complementa en materia de notificaciones. No altera su texto.' },
  ],
};

/* ---------- Estado: derogada ---------- */
const NORMA_DEROGADA = {
  id: 'l-17514',
  estado: 'derogada',
  area: 'Derecho de familia',
  tipo: 'Ley', numero: 'N° 17.514', fecha: '02 jul 2002', organo: 'Poder Legislativo',
  titulo: 'Violencia doméstica',
  resumen: 'Estableció medidas de protección frente a situaciones de violencia doméstica y los procesos cautelares correspondientes. Fue sustituida por un marco integral posterior.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  derogacion: { norma: 'Ley 19.580', normaId: 'l-19580', fecha: '22 dic 2017', dateLabel: '22 dic 2017', nota: 'La derogación es total: la materia pasó a regirse por el nuevo marco integral.' },
  versiones: [
    {
      id: 'v0', date: '2002-07-02', dateLabel: '02 jul 2002', kind: 'original',
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Declaración', text: 'Declárase de interés general las actividades orientadas a la prevención, detección temprana, atención y erradicación de la violencia doméstica.' },
        { num: 'Art. 2', title: 'Definición', text: 'Constituye violencia doméstica toda acción u omisión que menoscabe el goce de los derechos de las personas vinculadas por relaciones de afecto o convivencia.' },
        { num: 'Art. 9', title: 'Medidas cautelares', text: 'El tribunal puede disponer medidas de protección para hacer cesar la situación de riesgo, con carácter urgente y por el plazo que estime necesario.' },
      ],
    },
    {
      id: 'vd', date: '2017-12-22', dateLabel: '22 dic 2017', kind: 'derogacion', current: true,
      label: 'Ley 19.580', normaId: 'l-19580', tipoNorma: 'Ley',
      change: 'Derogó la presente ley. La materia pasó a regirse por la Ley 19.580 (violencia hacia las mujeres basada en género).',
      changed: [],
      articles: [], // sin texto vigente: fue derogada
    },
  ],
  referencias: [],
};

const NORMAS_BY_STATE = {
  modificada: NORMA_MODIFICADA,
  vigente: NORMA_SINCAMBIOS,
  derogada: NORMA_DEROGADA,
};

/* ---------- Diff por palabras (LCS) ---------- */
function tokenize(s) { return (s || '').match(/\s+|[^\s]+/g) || []; }
function diffWords(a, b) {
  const A = tokenize(a), B = tokenize(b);
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: 'eq', s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'del', s: A[i] }); i++; }
    else { out.push({ t: 'add', s: B[j] }); j++; }
  }
  while (i < n) out.push({ t: 'del', s: A[i++] });
  while (j < m) out.push({ t: 'add', s: B[j++] });
  return out;
}

// Diff a nivel de artículo entre dos snapshots (older -> newer)
function diffVersions(older, newer) {
  const oldMap = {}; older.articles.forEach(a => oldMap[a.num] = a);
  const newMap = {}; newer.articles.forEach(a => newMap[a.num] = a);
  const nums = [];
  newer.articles.forEach(a => nums.push(a.num));
  older.articles.forEach(a => { if (!newMap[a.num]) nums.push(a.num); });
  return nums.map(num => {
    const o = oldMap[num], nw = newMap[num];
    if (o && nw && o.text !== nw.text) return { num, title: nw.title, type: 'modificado', diff: diffWords(o.text, nw.text) };
    if (o && nw) return { num, title: nw.title, type: 'igual', text: nw.text };
    if (!o && nw) return { num, title: nw.title, type: 'agregado', diff: diffWords('', nw.text) };
    return { num, title: o.title, type: 'derogado', diff: diffWords(o.text, '') };
  });
}

// Versión vigente a una fecha dada (YYYY-MM-DD). Devuelve la última versión con date <= fecha.
function versionAtDate(norma, dateStr) {
  let v = null;
  for (const ver of norma.versiones) { if (ver.date <= dateStr) v = ver; }
  return v;
}

Object.assign(window, {
  NORMAS_BY_STATE, NORMA_MODIFICADA, NORMA_SINCAMBIOS, NORMA_DEROGADA,
  diffWords, diffVersions, versionAtDate,
});
