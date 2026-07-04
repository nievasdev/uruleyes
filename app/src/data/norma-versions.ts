import type { NormaDetalle, NormaVersion, DiffToken, DiffArticle } from '../types';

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

const A_V1 = [
  ...A_ORIG.map(a => ({ ...a })),
  { num: 'Art. 9 bis', title: 'Capacitación digital', text: 'El empleador facilita la capacitación necesaria para el uso adecuado de las herramientas digitales involucradas en el teletrabajo.' },
];

const A_V2 = A_V1.map(a => {
  if (a.num === 'Art. 3') return { ...a, text: a.text + ' El empleador provee los equipos e insumos necesarios para la prestación a distancia.' };
  if (a.num === 'Art. 7') return { ...a, text: a.text + ' y reembolsa los gastos en que el trabajador incurra como consecuencia directa de la prestación a distancia.' };
  return { ...a };
});

export const NORMA_MODIFICADA: NormaDetalle = {
  id: 'l-19978',
  estado: 'modificada',
  area: 'Derecho laboral',
  tipo: 'Ley', numero: 'N° 19.978', fecha: '20 ago 2021', organo: 'Poder Legislativo',
  titulo: 'Trabajo a distancia — marco general',
  resumen: 'Define el teletrabajo, lo establece como voluntario y reversible, y reconoce el derecho a la desconexión fuera del horario pactado. Decretos y leyes posteriores sumaron la provisión de equipos, el reembolso de gastos y la capacitación digital.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    { id: 'v0', date: '2021-08-20', dateLabel: '20 ago 2021', kind: 'original', label: 'Texto original', articles: A_ORIG },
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

export const NORMA_SINCAMBIOS: NormaDetalle = {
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

export const NORMA_DEROGADA: NormaDetalle = {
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
      articles: [],
    },
  ],
  referencias: [],
};

export const NORMA_DECRETO_86: NormaDetalle = {
  id: 'd-86-025',
  estado: 'vigente',
  area: 'Derecho laboral',
  tipo: 'Decreto', numero: 'N° 86/025', fecha: '12 mar 2025', organo: 'Poder Ejecutivo — MTSS',
  titulo: 'Régimen de teletrabajo — obligaciones del empleador',
  resumen: 'Obliga al empleador a proveer los equipos y a reembolsar los gastos de la modalidad a distancia, y ajusta el registro de la relación laboral ante el MTSS.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2025-03-12', dateLabel: '12 mar 2025', kind: 'original', current: true,
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'El presente decreto reglamenta las obligaciones del empleador en el régimen de teletrabajo establecido por la Ley 19.978.' },
        { num: 'Art. 2', title: 'Provisión de equipos', text: 'El empleador provee los equipos, herramientas e insumos necesarios para la prestación del trabajo a distancia. Podrá acordarse el uso de equipos propios del trabajador con la correspondiente compensación.' },
        { num: 'Art. 3', title: 'Reembolso de gastos', text: 'El empleador reembolsa los gastos en que el trabajador incurra como consecuencia directa y comprobable de la prestación a distancia, incluyendo conectividad y energía eléctrica en la proporción que corresponda.' },
        { num: 'Art. 4', title: 'Registro ante el MTSS', text: 'El empleador registra la modalidad de teletrabajo ante el Ministerio de Trabajo y Seguridad Social dentro de los treinta días de su implementación, según el procedimiento fijado por el Decreto 137/021.' },
        { num: 'Art. 5', title: 'Vigencia', text: 'El presente decreto entra en vigencia a partir de su publicación en el Diario Oficial.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 19.978', fecha: '20 ago 2021', titulo: 'Trabajo a distancia — marco general', normaId: 'l-19978', nota: 'Ley que este decreto reglamenta y modifica parcialmente.' },
    { tipo: 'Decreto', numero: 'N° 137/021', fecha: '04 may 2021', titulo: 'Registro de modalidades de trabajo ante el MTSS', normaId: 'd-137-021', nota: 'Regula el procedimiento de registro que este decreto actualiza.' },
  ],
};

export const NORMA_DECRETO_137: NormaDetalle = {
  id: 'd-137-021',
  estado: 'modificada',
  area: 'Derecho laboral',
  tipo: 'Decreto', numero: 'N° 137/021', fecha: '04 may 2021', organo: 'Poder Ejecutivo — MTSS',
  titulo: 'Registro de modalidades de trabajo ante el MTSS',
  resumen: 'Reglamenta cómo se inscriben y comunican las modalidades especiales de trabajo. Quedó parcialmente modificado por el Decreto 86/025.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2021-05-04', dateLabel: '04 may 2021', kind: 'original',
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'El presente decreto establece el procedimiento para el registro de modalidades especiales de trabajo ante el Ministerio de Trabajo y Seguridad Social.' },
        { num: 'Art. 2', title: 'Modalidades alcanzadas', text: 'Quedan comprendidas en el presente régimen las modalidades de teletrabajo, trabajo remoto y toda prestación que se realice total o parcialmente fuera del establecimiento del empleador.' },
        { num: 'Art. 3', title: 'Plazo de registro', text: 'El empleador registra la modalidad dentro de los treinta días corridos de su implementación, mediante el formulario electrónico habilitado por el MTSS.' },
        { num: 'Art. 4', title: 'Comunicación al trabajador', text: 'Simultáneamente con el registro, el empleador comunica al trabajador la inscripción realizada.' },
      ],
    },
    {
      id: 'v1', date: '2025-03-12', dateLabel: '12 mar 2025', kind: 'mod', current: true,
      label: 'Decreto 86/025', normaId: 'd-86-025', tipoNorma: 'Decreto',
      change: 'Actualizó el procedimiento de registro incorporando la obligación de declarar la provisión de equipos.',
      changed: [{ art: 'Art. 3', type: 'modificado' }],
      articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'El presente decreto establece el procedimiento para el registro de modalidades especiales de trabajo ante el Ministerio de Trabajo y Seguridad Social.' },
        { num: 'Art. 2', title: 'Modalidades alcanzadas', text: 'Quedan comprendidas en el presente régimen las modalidades de teletrabajo, trabajo remoto y toda prestación que se realice total o parcialmente fuera del establecimiento del empleador.' },
        { num: 'Art. 3', title: 'Plazo de registro', text: 'El empleador registra la modalidad dentro de los treinta días corridos de su implementación, mediante el formulario electrónico habilitado por el MTSS, declarando además el régimen de provisión de equipos acordado con el trabajador.' },
        { num: 'Art. 4', title: 'Comunicación al trabajador', text: 'Simultáneamente con el registro, el empleador comunica al trabajador la inscripción realizada.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 18.099', fecha: '24 ene 2007', titulo: 'Responsabilidad empresarial en tercerización', normaId: null, nota: 'Complementa el marco de obligaciones del empleador en modalidades especiales.' },
  ],
};

export const NORMA_INCL_FINANCIERA: NormaDetalle = {
  id: 'l-19210',
  estado: 'vigente',
  area: 'Derecho comercial',
  tipo: 'Ley', numero: 'N° 19.210', fecha: '29 abr 2014', organo: 'Poder Legislativo',
  titulo: 'Inclusión financiera — medios de pago electrónicos',
  resumen: 'Regula el pago de salarios y honorarios por medios electrónicos y los límites al uso de efectivo en operaciones de cierto monto.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2014-04-29', dateLabel: '29 abr 2014', kind: 'original', current: true,
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'La presente ley promueve la inclusión financiera de la población mediante el acceso y uso de medios de pago electrónicos.' },
        { num: 'Art. 2', title: 'Pago de salarios', text: 'Los empleadores abonan los salarios, sueldos y toda remuneración de sus trabajadores mediante acreditación en cuenta en institución de intermediación financiera o instrumento de dinero electrónico.' },
        { num: 'Art. 3', title: 'Límites al efectivo', text: 'Las operaciones de compraventa de bienes inmuebles, de vehículos automotores, de aeronaves y de embarcaciones que superen determinados montos deben realizarse por medios de pago electrónicos.' },
        { num: 'Art. 4', title: 'Beneficios fiscales', text: 'Las personas físicas que abonen bienes y servicios mediante débito o crédito electrónico acceden a los beneficios fiscales establecidos en la reglamentación.' },
        { num: 'Art. 5', title: 'Reglamentación', text: 'El Banco Central del Uruguay y el Poder Ejecutivo dictarán las normas reglamentarias necesarias para la aplicación de la presente ley.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 18.910', fecha: '25 may 2012', titulo: 'Presupuesto Nacional — disposiciones varias', normaId: null, nota: 'Antecedente normativo en materia de medios de pago.' },
  ],
};

export const NORMA_VIOLENCIA_GENERO: NormaDetalle = {
  id: 'l-19580',
  estado: 'vigente',
  area: 'Derecho de familia',
  tipo: 'Ley', numero: 'N° 19.580', fecha: '22 dic 2017', organo: 'Poder Legislativo',
  titulo: 'Violencia hacia las mujeres basada en género',
  resumen: 'Crea un sistema de respuesta integral, define medidas cautelares y procesos especiales, y asigna competencias a los juzgados especializados.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2017-12-22', dateLabel: '22 dic 2017', kind: 'original', current: true,
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'La presente ley tiene por objeto garantizar el derecho de las mujeres a una vida libre de violencia basada en género.' },
        { num: 'Art. 2', title: 'Definición', text: 'Se entiende por violencia basada en género hacia las mujeres toda conducta, acción u omisión, en el ámbito público o privado, que cause muerte, daño o sufrimiento físico, sexual, psicológico, económico, patrimonial o simbólico a las mujeres.' },
        { num: 'Art. 3', title: 'Tipos de violencia', text: 'Constituyen tipos de violencia basada en género la violencia doméstica, el femicidio, la violencia sexual, el acoso sexual, la violencia laboral y la violencia obstétrica, entre otras.' },
        { num: 'Art. 36', title: 'Medidas cautelares', text: 'En cualquier momento del proceso, el tribunal puede adoptar medidas cautelares tendientes a hacer cesar la violencia, preservar la integridad física y psíquica de la víctima y sus hijos.' },
        { num: 'Art. 37', title: 'Competencia', text: 'Son competentes los juzgados letrados de familia especializados en violencia basada en género, en la capital, y los juzgados letrados de familia en el interior del país.' },
        { num: 'Art. 84', title: 'Derogación', text: 'Derógase la Ley 17.514, de 2 de julio de 2002, así como toda disposición que se oponga a la presente ley.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 17.514', fecha: '02 jul 2002', titulo: 'Violencia doméstica', normaId: 'l-17514', nota: 'Derogada por esta ley al establecerse el nuevo marco integral.' },
  ],
};

export const NORMA_ARRENDAMIENTOS: NormaDetalle = {
  id: 'l-14219',
  estado: 'vigente',
  area: 'Derecho civil',
  tipo: 'Ley', numero: 'N° 14.219', fecha: '06 jul 1974', organo: 'Poder Legislativo',
  titulo: 'Arrendamientos y desalojos',
  resumen: 'Regula los contratos de arrendamiento urbano y rural, las causales de desalojo y los plazos de lanzamiento del ocupante.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '1974-07-06', dateLabel: '06 jul 1974', kind: 'original', current: true,
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Ámbito', text: 'La presente ley regula los contratos de arrendamiento de inmuebles urbanos y suburbanos destinados a vivienda, comercio o industria.' },
        { num: 'Art. 2', title: 'Plazo mínimo', text: 'El plazo mínimo de los arrendamientos urbanos es de dos años, salvo acuerdo expreso en contrario para vivienda de temporada u otras modalidades especiales.' },
        { num: 'Art. 3', title: 'Causales de desalojo', text: 'Procede el desalojo cuando el arrendatario no paga el precio convenido, subarrienda sin autorización, destina el inmueble a uso diferente del pactado o vence el plazo sin renovación.' },
        { num: 'Art. 4', title: 'Proceso de desalojo', text: 'El proceso de desalojo se sustancia por las normas del proceso extraordinario. El juez fija el plazo de lanzamiento, que no puede ser inferior a veinte días desde la sentencia ejecutoriada.' },
        { num: 'Art. 5', title: 'Depósito de garantía', text: 'Las partes pueden pactar un depósito de garantía de hasta dos mensualidades, que el arrendador restituye al finalizar el contrato salvo daños imputables al arrendatario.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 16.603', fecha: '19 oct 1994', titulo: 'Código Civil', normaId: null, nota: 'Marco general del que se derivan las disposiciones sobre contratos de arrendamiento.' },
  ],
};

export const NORMA_CPP: NormaDetalle = {
  id: 'l-19293',
  estado: 'modificada',
  area: 'Derecho penal',
  tipo: 'Ley', numero: 'N° 19.293', fecha: '19 dic 2014', organo: 'Poder Legislativo',
  titulo: 'Código del Proceso Penal',
  resumen: 'Establece el proceso penal acusatorio, separa la función de investigar de la de juzgar y ordena las garantías del imputado.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2014-12-19', dateLabel: '19 dic 2014', kind: 'original',
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Sistema acusatorio', text: 'El proceso penal se rige por el sistema acusatorio. Las funciones de investigar y acusar corresponden al Ministerio Público; la de juzgar, al tribunal.' },
        { num: 'Art. 2', title: 'Principio de inocencia', text: 'Toda persona imputada de un delito se presume inocente y debe ser tratada como tal mientras no se declare su culpabilidad por sentencia ejecutoriada.' },
        { num: 'Art. 3', title: 'Garantías del imputado', text: 'El imputado tiene derecho a ser informado sin demora de la imputación, a comunicarse con su defensor, a no declarar contra sí mismo y a ser juzgado en plazo razonable.' },
        { num: 'Art. 127', title: 'Formalización', text: 'La formalización es la comunicación que el fiscal efectúa al imputado, en presencia del juez, de que desarrolla una investigación en su contra por uno o más hechos determinados.' },
        { num: 'Art. 272', title: 'Juicio oral', text: 'El juicio oral es público, contradictorio y continuo. Las partes presentan sus pruebas, interrogan testigos y peritos ante el tribunal que dictará sentencia.' },
      ],
    },
    {
      id: 'v1', date: '2020-07-09', dateLabel: '09 jul 2020', kind: 'mod', current: true,
      label: 'Ley 19.889', tipoNorma: 'Ley',
      change: 'Incorporó modificaciones en materia de prisión preventiva y plazos de investigación.',
      changed: [{ art: 'Art. 224', type: 'modificado' }, { art: 'Art. 225', type: 'modificado' }],
      articles: [
        { num: 'Art. 1', title: 'Sistema acusatorio', text: 'El proceso penal se rige por el sistema acusatorio. Las funciones de investigar y acusar corresponden al Ministerio Público; la de juzgar, al tribunal.' },
        { num: 'Art. 2', title: 'Principio de inocencia', text: 'Toda persona imputada de un delito se presume inocente y debe ser tratada como tal mientras no se declare su culpabilidad por sentencia ejecutoriada.' },
        { num: 'Art. 3', title: 'Garantías del imputado', text: 'El imputado tiene derecho a ser informado sin demora de la imputación, a comunicarse con su defensor, a no declarar contra sí mismo y a ser juzgado en plazo razonable.' },
        { num: 'Art. 127', title: 'Formalización', text: 'La formalización es la comunicación que el fiscal efectúa al imputado, en presencia del juez, de que desarrolla una investigación en su contra por uno o más hechos determinados.' },
        { num: 'Art. 224', title: 'Prisión preventiva — requisitos', text: 'La prisión preventiva procede cuando sea indispensable para asegurar la comparecencia del imputado, la integridad de la investigación o la seguridad de la víctima. Su duración no puede exceder de doce meses.' },
        { num: 'Art. 272', title: 'Juicio oral', text: 'El juicio oral es público, contradictorio y continuo. Las partes presentan sus pruebas, interrogan testigos y peritos ante el tribunal que dictará sentencia.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 19.889', fecha: '09 jul 2020', titulo: 'Ley de Urgente Consideración', normaId: null, nota: 'Modificó disposiciones sobre prisión preventiva y plazos.' },
  ],
};

export const NORMA_REFORMA_TRIBUTARIA: NormaDetalle = {
  id: 'l-18083',
  estado: 'modificada',
  area: 'Derecho tributario',
  tipo: 'Ley', numero: 'N° 18.083', fecha: '27 dic 2006', organo: 'Poder Legislativo',
  titulo: 'Reforma tributaria — IRPF e IASS',
  resumen: 'Crea el Impuesto a la Renta de las Personas Físicas, reordena el sistema impositivo y deroga tributos superpuestos.',
  fuente: 'IMPO', fuenteUrl: 'https://www.impo.com.uy/',
  versiones: [
    {
      id: 'v0', date: '2006-12-27', dateLabel: '27 dic 2006', kind: 'original',
      label: 'Texto original', articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'La presente ley reforma el sistema tributario nacional, creando el Impuesto a la Renta de las Personas Físicas (IRPF) y el Impuesto de Asistencia a la Seguridad Social (IASS).' },
        { num: 'Art. 2', title: 'Hecho generador del IRPF', text: 'Están gravadas por el IRPF las rentas de trabajo, de capital, de actividades empresariales unipersonales y los incrementos patrimoniales de las personas físicas residentes en Uruguay.' },
        { num: 'Art. 3', title: 'Franjas y tasas', text: 'El IRPF se liquida por franjas progresivas de renta. Las tasas van del 10% al 36% para las rentas de trabajo, según la escala establecida por el Poder Ejecutivo.' },
        { num: 'Art. 4', title: 'IASS', text: 'El IASS grava las jubilaciones y pensiones que superen determinados montos, aplicándose tasas progresivas equivalentes a las del IRPF.' },
        { num: 'Art. 5', title: 'Derogaciones', text: 'Deróganse el Impuesto a las Retribuciones Personales, el Impuesto al Patrimonio de las Personas Físicas y demás tributos que se opongan a la presente ley.' },
      ],
    },
    {
      id: 'v1', date: '2009-09-14', dateLabel: '14 sep 2009', kind: 'mod', current: true,
      label: 'Ley 18.718', tipoNorma: 'Ley',
      change: 'Incorporó ajustes en el cálculo de los núcleos familiares y opciones de liquidación conjunta.',
      changed: [{ art: 'Art. 6', type: 'agregado' }],
      articles: [
        { num: 'Art. 1', title: 'Objeto', text: 'La presente ley reforma el sistema tributario nacional, creando el Impuesto a la Renta de las Personas Físicas (IRPF) y el Impuesto de Asistencia a la Seguridad Social (IASS).' },
        { num: 'Art. 2', title: 'Hecho generador del IRPF', text: 'Están gravadas por el IRPF las rentas de trabajo, de capital, de actividades empresariales unipersonales y los incrementos patrimoniales de las personas físicas residentes en Uruguay.' },
        { num: 'Art. 3', title: 'Franjas y tasas', text: 'El IRPF se liquida por franjas progresivas de renta. Las tasas van del 10% al 36% para las rentas de trabajo, según la escala establecida por el Poder Ejecutivo.' },
        { num: 'Art. 4', title: 'IASS', text: 'El IASS grava las jubilaciones y pensiones que superen determinados montos, aplicándose tasas progresivas equivalentes a las del IRPF.' },
        { num: 'Art. 5', title: 'Derogaciones', text: 'Deróganse el Impuesto a las Retribuciones Personales, el Impuesto al Patrimonio de las Personas Físicas y demás tributos que se opongan a la presente ley.' },
        { num: 'Art. 6', title: 'Liquidación por núcleo familiar', text: 'Los contribuyentes que integren un núcleo familiar pueden optar por liquidar el IRPF de forma conjunta. La opción se ejerce anualmente y es irrevocable para el ejercicio correspondiente.' },
      ],
    },
  ],
  referencias: [
    { tipo: 'Ley', numero: 'N° 18.718', fecha: '14 sep 2009', titulo: 'Modificaciones al IRPF — núcleo familiar', normaId: null, nota: 'Incorporó la opción de liquidación conjunta por núcleo familiar.' },
    { tipo: 'Ley', numero: 'N° 18.083', fecha: '27 dic 2006', titulo: 'DGI — normativa general', normaId: null, nota: 'Marco general de administración y fiscalización tributaria.' },
  ],
};

export const NORMAS_BY_ID: Record<string, NormaDetalle> = {
  'l-19978': NORMA_MODIFICADA,
  'd-500-991': NORMA_SINCAMBIOS,
  'l-17514': NORMA_DEROGADA,
  'd-86-025': NORMA_DECRETO_86,
  'd-137-021': NORMA_DECRETO_137,
  'l-19210': NORMA_INCL_FINANCIERA,
  'l-19580': NORMA_VIOLENCIA_GENERO,
  'l-14219': NORMA_ARRENDAMIENTOS,
  'l-19293': NORMA_CPP,
  'l-18083': NORMA_REFORMA_TRIBUTARIA,
};

function tokenize(s: string): string[] {
  return (s || '').match(/\s+|[^\s]+/g) || [];
}

export function diffWords(a: string, b: string): DiffToken[] {
  const A = tokenize(a), B = tokenize(b);
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffToken[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ t: 'eq', s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'del', s: A[i] }); i++; }
    else { out.push({ t: 'add', s: B[j] }); j++; }
  }
  while (i < n) out.push({ t: 'del', s: A[i++] });
  while (j < m) out.push({ t: 'add', s: B[j++] });
  return out;
}

export function diffVersions(older: NormaVersion, newer: NormaVersion): DiffArticle[] {
  const oldMap: Record<string, (typeof older.articles)[0]> = {};
  older.articles.forEach(a => oldMap[a.num] = a);
  const newMap: Record<string, (typeof newer.articles)[0]> = {};
  newer.articles.forEach(a => newMap[a.num] = a);
  const nums: string[] = [];
  newer.articles.forEach(a => nums.push(a.num));
  older.articles.forEach(a => { if (!newMap[a.num]) nums.push(a.num); });
  return nums.map(num => {
    const o = oldMap[num], nw = newMap[num];
    if (o && nw && o.text !== nw.text) return { num, title: nw.title, type: 'modificado' as const, diff: diffWords(o.text, nw.text) };
    if (o && nw) return { num, title: nw.title, type: 'igual' as const, diff: [], text: nw.text };
    if (!o && nw) return { num, title: nw.title, type: 'agregado' as const, diff: diffWords('', nw.text) };
    return { num, title: o.title, type: 'derogado' as const, diff: diffWords(o.text, '') };
  });
}

export function versionAtDate(norma: NormaDetalle, dateStr: string): NormaVersion | null {
  let v: NormaVersion | null = null;
  for (const ver of norma.versiones) { if (ver.date <= dateStr) v = ver; }
  return v;
}
