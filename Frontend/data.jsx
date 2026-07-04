// data.jsx — corpus de demostración del buscador Uruleyes.
// Normas verosímiles para probar la pantalla. Cada ficha lleva SIEMPRE
// fuente oficial. No representamos al Estado: es un servicio privado.

const NORMAS = [
  {
    id: 'd-86-025',
    area: 'Derecho laboral',
    estado: 'vigente',
    tipo: 'Decreto',
    numero: 'N° 86/025',
    fecha: '12 mar 2025',
    organo: 'Poder Ejecutivo — MTSS',
    titulo: 'Régimen de teletrabajo — obligaciones del empleador',
    resumen: 'Obliga al empleador a proveer los equipos y a reembolsar los gastos de la modalidad a distancia, y ajusta el registro de la relación laboral ante el MTSS.',
    modifica: 'Decreto 137/021',
    referencias: 'Ley 19.978',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['teletrabajo', 'trabajo a distancia', 'empleador', 'laboral', 'mtss', 'equipos', 'home office', 'remoto'],
  },
  {
    id: 'l-19978',
    area: 'Derecho laboral',
    estado: 'modificada',
    tipo: 'Ley',
    numero: 'N° 19.978',
    fecha: '20 ago 2021',
    organo: 'Poder Legislativo',
    titulo: 'Trabajo a distancia — marco general',
    resumen: 'Define el teletrabajo, establece su carácter voluntario y reversible, y fija el derecho a la desconexión fuera del horario pactado.',
    modifica: null,
    referencias: 'Ley 16.713',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['teletrabajo', 'trabajo a distancia', 'desconexión', 'laboral', 'voluntario', 'remoto', 'home office'],
  },
  {
    id: 'd-137-021',
    area: 'Derecho laboral',
    estado: 'modificada',
    tipo: 'Decreto',
    numero: 'N° 137/021',
    fecha: '04 may 2021',
    organo: 'Poder Ejecutivo — MTSS',
    titulo: 'Registro de modalidades de trabajo ante el MTSS',
    resumen: 'Reglamenta cómo se inscriben y comunican las modalidades especiales de trabajo. Quedó parcialmente modificado por el Decreto 86/025.',
    modifica: null,
    referencias: 'Ley 18.099',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['teletrabajo', 'registro', 'mtss', 'laboral', 'modalidad', 'empleador'],
  },
  {
    id: 'l-19210',
    area: 'Derecho comercial',
    estado: 'vigente',
    tipo: 'Ley',
    numero: 'N° 19.210',
    fecha: '29 abr 2014',
    organo: 'Poder Legislativo',
    titulo: 'Inclusión financiera — medios de pago electrónicos',
    resumen: 'Regula el pago de salarios y honorarios por medios electrónicos y los límites al uso de efectivo en operaciones de cierto monto.',
    modifica: null,
    referencias: 'Ley 18.910',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['inclusión financiera', 'pagos', 'salario', 'electrónico', 'efectivo', 'comercial', 'honorarios'],
  },
  {
    id: 'l-19580',
    area: 'Derecho de familia',
    estado: 'vigente',
    tipo: 'Ley',
    numero: 'N° 19.580',
    fecha: '22 dic 2017',
    organo: 'Poder Legislativo',
    titulo: 'Violencia hacia las mujeres basada en género',
    resumen: 'Crea un sistema de respuesta integral, define medidas cautelares y procesos especiales, y asigna competencias a los juzgados especializados.',
    modifica: null,
    referencias: 'Ley 17.514',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['violencia', 'género', 'mujeres', 'familia', 'cautelar', 'medidas'],
  },
  {
    id: 'd-500-991',
    area: 'Derecho administrativo',
    estado: 'vigente',
    tipo: 'Decreto',
    numero: 'N° 500/991',
    fecha: '27 sep 1991',
    organo: 'Poder Ejecutivo',
    titulo: 'Procedimiento administrativo común',
    resumen: 'Fija las reglas del procedimiento ante la Administración: vista, plazos, notificaciones y recursos administrativos.',
    modifica: null,
    referencias: 'Decreto 420/007',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['procedimiento', 'administrativo', 'recursos', 'notificación', 'plazos', 'administración'],
  },
  {
    id: 'l-14219',
    area: 'Derecho civil',
    estado: 'vigente',
    tipo: 'Ley',
    numero: 'N° 14.219',
    fecha: '06 jul 1974',
    organo: 'Poder Legislativo',
    titulo: 'Arrendamientos y desalojos',
    resumen: 'Regula los contratos de arrendamiento urbano y rural, las causales de desalojo y los plazos de lanzamiento del ocupante.',
    modifica: null,
    referencias: 'Ley 16.603',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['arrendamiento', 'alquiler', 'desalojo', 'civil', 'inquilino', 'propietario', 'lanzamiento', 'contrato'],
  },
  {
    id: 'l-19293',
    area: 'Derecho penal',
    estado: 'modificada',
    tipo: 'Ley',
    numero: 'N° 19.293',
    fecha: '19 dic 2014',
    organo: 'Poder Legislativo',
    titulo: 'Código del Proceso Penal',
    resumen: 'Establece el proceso penal acusatorio, separa la función de investigar de la de juzgar y ordena las garantías del imputado.',
    modifica: null,
    referencias: 'Ley 19.889',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['penal', 'proceso', 'delito', 'imputado', 'fiscalía', 'acusatorio', 'pena', 'garantías'],
  },
  {
    id: 'l-18083',
    area: 'Derecho tributario',
    estado: 'modificada',
    tipo: 'Ley',
    numero: 'N° 18.083',
    fecha: '27 dic 2006',
    organo: 'Poder Legislativo',
    titulo: 'Reforma tributaria — IRPF e IASS',
    resumen: 'Crea el Impuesto a la Renta de las Personas Físicas, reordena el sistema impositivo y deroga tributos superpuestos.',
    modifica: null,
    referencias: 'Ley 18.718',
    fuente: 'IMPO',
    fuenteUrl: 'https://www.impo.com.uy/',
    keys: ['tributario', 'impuesto', 'irpf', 'renta', 'dgi', 'iass', 'tributo', 'fiscal'],
  },
];

// Búsqueda en lenguaje natural (demo): tokeniza y puntúa contra keys/título/área.
function buscarNormas(query) {
  const q = (query || '').toLowerCase().trim();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(t => t.length > 2);
  if (tokens.length === 0) return [];
  const scored = NORMAS.map(n => {
    const hay = (n.titulo + ' ' + n.area + ' ' + n.resumen + ' ' + n.keys.join(' ') + ' ' + n.numero).toLowerCase();
    let score = 0;
    tokens.forEach(t => {
      if (n.keys.some(k => k.includes(t) || t.includes(k))) score += 3;
      if (hay.includes(t)) score += 1;
    });
    return { n, score };
  }).filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.map(x => x.n);
}

const EJEMPLOS = [
  'teletrabajo obligaciones del empleador',
  'pago de salarios electrónico',
  'medidas cautelares violencia de género',
  'recursos administrativos plazos',
];

// Una norma por rama jurídica, en orden, para la pantalla de muestra de resultados.
const ORDEN_RAMAS = [
  'Derecho laboral', 'Derecho administrativo', 'Derecho comercial',
  'Derecho de familia', 'Derecho civil', 'Derecho penal', 'Derecho tributario',
];
function ejemploPorRama() {
  return ORDEN_RAMAS
    .map(area => NORMAS.find(n => n.area === area))
    .filter(Boolean);
}

Object.assign(window, { NORMAS, buscarNormas, EJEMPLOS, ejemploPorRama });
