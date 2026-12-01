---
name: revisar-sugerencias
description: Rutina diaria de moderación de las sugerencias de reformulación de búsqueda ("probá con: …"). Revisa las candidatas pendientes que propusieron la minería de pares reales y el modelo local, y las aprueba o las rechaza aplicando el criterio del proyecto. Usar cuando Mauro pida revisar sugerencias, moderar el buscador, o correr la revisión de la mañana.
---

# Revisar sugerencias de reformulación

Uruleyes le ofrece al usuario "probá con: `<otra consulta>`" cuando su búsqueda
está mal expresada. Esas sugerencias las proponen dos jobs offline
(`--sugerencias`, minería de pares reales del log; `--sugerencias-llm`, un
modelo local) y **ninguna llega a producción sin aprobación**. Esta skill es
esa aprobación.

## Antes que nada: qué estás decidiendo

Aprobar una sugerencia significa que un abogado que busque mal va a ver, en
producción, un link que le propone otra búsqueda. Si la sugerencia lo manda a
un tema distinto del que quería, le hiciste perder tiempo en algo que él cree
que es una pista del sistema. Ese es el daño a evitar; el daño de rechazar de
más es simplemente que el buscador no sugiere nada, que es como está hoy.

**Ante la duda, rechazar.**

## El criterio

Es el mismo que ya rige la moderación del feedback de relevancia:

> **Aprobar si refleja cómo busca la gente, no si es jurídicamente exacto.**

Una sugerencia no es una afirmación sobre el derecho, es una traducción de
vocabulario. "Echar a un empleado" → "notoria mala conducta" se aprueba porque
así es como está redactada la norma, aunque despedir no sea lo mismo que la
notoria mala conducta en términos jurídicos.

### Aprobar cuando

- La sugerencia es el término técnico de lo que la persona describió en
  lenguaje coloquial.
- Viene de `origen: par_real` y las dos consultas **hablan del mismo tema**.
  Ver la advertencia de abajo sobre `personas`.
- La consulta original claramente no iba a encontrar nada útil por sí sola.

> ⚠ **No esperes `personas >= 2`.** Medido sobre 25 días de tráfico real:
> CERO pares se repitieron entre dos personas distintas. Todo lo que veas va a
> decir `personas: 1`. El peso de la decisión cae entero sobre vos: la
> evidencia estadística no existe a este volumen de tráfico.

### Rechazar cuando

- **Cambia el tema.** La minería arma los pares con búsquedas consecutivas de
  una misma persona, y la gente busca varias cosas distintas seguidas. El
  filtro de solape conceptual (`SOLAPE_MINIMO` en `sugerencias-core.ts`) saca
  la mayoría de estos antes de que los veas — medido, bajó de 47 candidatas
  con ~7 buenas a 13 con 12 buenas — pero no es infalible: si las dos
  consultas comparten palabras y aun así hablan de cosas distintas, pasa.
- **Ensancha en vez de precisar.** "Despido indirecto" → "Despido" es un par
  real minado que hay que rechazar: la sugerencia es peor consulta que la
  original. **Este es el caso que el filtro automático NO puede ver** (comparte
  todos los tokens), así que es el que más depende de vos. Distinguir "podó
  palabras de relleno" (bueno: "Ley que regula documentación para despacho de
  embarcaciones" → "Despacho de embarcaciones") de "perdió el calificativo que
  importaba" (malo: el del despido) requiere entender la consulta.
- **Estrecha a un caso particular que la persona no pidió.** Ojo con la
  diferencia: agregar precisión que la persona misma agregó después es BUENO
  ("Cambio de firma" → "Cambio de firma de empresa", "Yogur" → "Yogur acidez");
  lo malo es meterle un supuesto que no estaba en su consulta ("despido" →
  "despido colectivo"). Si el término extra salió de la propia persona en la
  búsqueda siguiente, va; si lo inventó el modelo, no.
- **Tiene cualquier número.** No debería llegar nunca (el filtro los descarta),
  así que si ves uno, algo se rompió: rechazá y avisale a Mauro.
- **Es una respuesta y no una búsqueda.** El producto devuelve fuentes, no
  conclusiones jurídicas (principio 4 de `docs/decisiones-busqueda.md`). Si la
  sugerencia parece asesoramiento, no va.
- **Es casi igual a la original.** Sugerir lo que ya escribió es ruido.
- Viene de `origen: llm` y no le encontrás sentido claro. El modelo no tiene
  contexto del caso: no le des el beneficio de la duda.

## Cómo se corre

Para **mirar** lo pendiente, el CLI, desde la raíz del repo del backend:

```bash
npx tsx src/ingesta/index.ts --sugerencias --revisar
```

Contra producción, por SSH y siempre contra localhost (política de
`CLAUDE.md` — nunca contra el dominio público). `URULEYES_SSH` es el
`usuario@host` del server y `URULEYES_DIR` la carpeta del deploy:

```bash
tailscale ssh "$URULEYES_SSH" "cd $URULEYES_DIR && npx tsx src/ingesta/index.ts --sugerencias --revisar"
```

El CLI es **solo lectura**: aprobar y rechazar se hacen desde el panel interno
(pestaña Sugerencias) o, si preferís curl, con los endpoints admin:

```bash
curl -X POST -H "X-Admin-Key: $ADMIN_KEY" http://127.0.0.1:4000/api/admin/sugerencias/<id>/aprobar
curl -X POST -H "X-Admin-Key: $ADMIN_KEY" http://127.0.0.1:4000/api/admin/sugerencias/<id>/rechazar
```

**Por qué no hay comando de CLI para aprobar**: el buscador tiene las
sugerencias en un mapa en memoria que se recarga al arrancar y tras cada
mutación por `/api/admin/sugerencias`. El CLI corre en otro proceso, así que
escribiría la tabla sin que el server en vivo se entere — verificado a mano:
aprobada por CLI, la búsqueda seguía devolviendo `sugerencia: null`. Existieron
`--aprobar`/`--baja` y se quitaron justamente por eso.

### Escribir una sugerencia a mano

Es el camino principal hoy (el job automático casi no propone nada con el
tráfico actual). Se hace desde el formulario de alta de la pestaña Sugerencias
del panel: consulta del usuario + reformulación, y se publica al guardar. La
consulta se escribe tal cual la escribiría la persona; el backend la normaliza
solo.

## Cómo leer la evidencia

Cada candidata trae:

- **origen** — `par_real` (la reformuló gente de verdad), `llm` (la escribió el
  modelo), `manual` (la cargó alguien a mano).
- **personas** — cuidado, **significa dos cosas distintas según el origen**:
  - en `par_real`, las personas que hicieron ESA reformulación → evidencia a
    favor de la sugerencia;
  - en `llm`, las personas que hicieron la consulta fallida → evidencia de que
    el problema existe, y **nada** sobre si la reescritura del modelo es buena.
    No la leas como respaldo: una sugerencia inventada con `personas: 5` sigue
    siendo una sugerencia inventada.

  En la práctica hoy siempre vale 1 en `par_real` (ver la advertencia de
  arriba). Si algún día ves un 2, prestale mucha atención.
- **totalMal / totalBien** — cuántos resultados devuelve cada consulta. Ojo:
  que la sugerida devuelva muchos no la hace buena. Devolver 2.000 resultados
  suele ser peor que devolver 12.
- **sinResultados** — cuántas veces la consulta original devolvió cero.

## Un detalle que importa

Rechazar **no borra**: marca la fila como `rechazada` y la deja ahí. Eso es a
propósito — es la lápida que evita que la próxima corrida de minería vuelva a
proponer exactamente lo mismo. Por eso no hay ningún endpoint que borre filas
de `sugerencias_query`: rechazar es la baja.

## Al terminar

Decile a Mauro qué aprobaste, qué rechazaste y por qué — sobre todo los
rechazos por "cambia el tema" y por "ensancha", que son los que enseñan a
ajustar el filtro de solape y el prompt del modelo.

### Cuándo lo ve un usuario

No es inmediato, y conviene decirlo bien:

1. **Origen (el server)**: si aprobaste por el panel o el endpoint admin, el
   mapa en memoria se recarga en esa misma llamada y la API ya responde con la
   sugerencia. Si aprobaste por CLI, no — hay que reiniciar el contenedor.
2. **Edge (Cloudflare)**: las respuestas de `/api/buscar/*` salen con
   `s-maxage=7200`, así que para una consulta que ya está cacheada en el edge
   pueden pasar **hasta 2 horas** hasta que la sugerencia se vea. Es el mismo
   comportamiento que tienen los sinónimos y los alias.

O sea: si aprobás algo y lo probás en el buscador y no aparece, antes de
suponer que se rompió, comprobá contra el origen por SSH (`tailscale ssh
"$URULEYES_SSH" "curl -s 'http://127.0.0.1:4000/api/buscar/leyes?q=...'"`). Si
ahí está, es el cache y hay que esperar.
