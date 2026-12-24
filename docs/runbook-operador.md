# Manual del operador — ExamplePerson1

Esta guía es para la persona que administra el panel **ExamplePerson1** en el día a día
(tesorería o secretaría de la iglesia). No necesita conocimientos técnicos. Todas las
acciones descritas aquí se hacen desde el panel web; los nombres de botones y secciones
aparecen tal como los verá en pantalla.

> Este documento acompaña al [README](../README.es.md), que está dirigido a quien instala y
> despliega la aplicación.

---

## 1. Qué es el panel y los roles

ExamplePerson1 emite **Comprobantes de Donación Electrónicos (CDE)** ante el Ministerio de
Hacienda y envía por correo el comprobante en PDF al donante. El menú lateral tiene estas
secciones: **Documentos**, **Fallos**, **Contingencia**, **Auditoría**, **Usuarios**,
**Exportar** y **Configuración**. No todas aparecen para todos los usuarios: dependen de su
rol.

| Rol | Qué puede hacer |
|---|---|
| **Consulta** | Ver documentos, el historial de contingencias y la auditoría. |
| **Operador** | Además: emitir un CDE rápido, reenviar correos, reintentar fallos e invalidar. |
| **Administrador** | Además: crear usuarios y exportar el F960. |
| **Propietario** | Además: la sección **Configuración** (credenciales, ambiente, correo, alertas). |

Si olvidó su contraseña, en la pantalla de ingreso pulse **¿Olvidó su contraseña?** y siga
el enlace que llegará a su correo. Por seguridad, tras varios intentos fallidos el sistema
lo hará esperar unos minutos antes de reintentar.

La **Auditoría** ahora registra el usuario que realizó cada acción, su IP y el contexto de
la solicitud (ubicación, ISP, navegador, TLS/protocolo); pulse la flecha de una fila para
ver el detalle. Las entradas anteriores a esta versión no tienen IP ni contexto.

---

## 2. El flujo normal de una donación

Cuando un donante paga por **Wompi**, todo ocurre solo:

1. Wompi avisa al sistema del pago aprobado.
2. El sistema arma el CDE, lo firma y lo transmite al Ministerio de Hacienda.
3. Al recibir el **sello** de Hacienda, envía al donante su comprobante en PDF por correo.

Usted no tiene que hacer nada en el caso normal. En **Documentos** verá el CDE con el
estado **Aceptado** y su **Sello**. Solo intervenga si algo aparece en **Fallos**
(sección 6); los CDE **En trámite** se resuelven solos (sección 7).

---

## 3. Donaciones en línea (página /donar)

Además del enlace de pago fijo de Wompi, la aplicación publica una página **/donar**. Los datos del
donante se **dividen** entre el formulario y la pantalla de pago de Wompi:

- **Formulario /donar:** el **documento** fiscal y la **dirección** (departamento, municipio,
  distrito y complemento), además del teléfono opcional y el monto.
- **Pantalla de Wompi:** el **nombre** y el **correo**, que Wompi pide obligatoriamente en su propia
  pantalla de pago (no se pueden desactivar ni rellenar por adelantado).

Con esas dos fuentes el sistema arma el comprobante, así que el CDE sale con la información correcta
del donante sin que usted tenga que capturarla.

**Tipos de documento aceptados en /donar:** DUI (con validación del dígito verificador), Empresa,
Otro (texto libre), Pasaporte y Carnet de Residente (de 5 a 30 caracteres). Las empresas donan con
NIT y razón social: cuando el donante elige **Empresa**, el formulario le pide el **NIT de la
empresa** (14 dígitos) y la **razón social**, y es esa razón social (no el nombre de la tarjeta con
la que se pagó) la que aparece como donante en el comprobante. La opción se llama «Empresa» y no
«NIT» a propósito: muchas personas naturales todavía conservan un NIT personal antiguo, pero para
donar como persona natural el documento correcto es el DUI.

**Donantes en el extranjero:** el formulario tiene la casilla **«Resido en el extranjero»**. Al
marcarla, en lugar de departamento/municipio/distrito el donante elige su **país** y escribe su
dirección completa. El comprobante sale con esa dirección y el nombre del país, y Hacienda lo recibe
con los códigos oficiales para direcciones extranjeras. No requiere ninguna acción suya: es parte del
mismo flujo automático.

**Cómo funciona:**

1. El donante abre la página **/donar**, completa el documento y la dirección, y elige el monto.
2. El sistema valida los datos y genera un **enlace de pago de un solo uso** en Wompi.
3. En la pantalla de Wompi, el donante escribe su **nombre** y **correo** y paga.
4. Cuando el donante paga, Wompi avisa al sistema, que arma y transmite el CDE combinando el
   documento y la dirección del formulario con el nombre y el correo de Wompi; al recibir el sello de
   Hacienda, envía el comprobante por correo.
5. La página del donante muestra automáticamente la confirmación.

**Dónde ver las donaciones:** en la sección **Donaciones** (rol Administrador o superior) verá
todas las donaciones en línea recibidas, de El Salvador y de Estados Unidos, de la más reciente a la
más antigua. Cada fila lleva la marca del país que la recibió:

| País | Comprobante que muestra |
|---|---|
| 🇸🇻 **El Salvador** (Wompi) | El estado del CDE y su **Número de control**. Si dice **Comprobante pendiente**, el pago ya se recibió y el CDE se está emitiendo. |
| 🇺🇸 **EE. UU.** (Stripe) | El estado del correo de agradecimiento y, si aplica, el reembolso. Estas donaciones no llevan CDE. |

Puede buscar por nombre, correo o número de control, filtrar por país y por fechas (en hora de El
Salvador), y usar **Cargar más** para ver donaciones anteriores. Los intentos que el donante nunca
pagó no aparecen: no son donaciones. Los CDE emitidos a mano (por ejemplo, con el **CDE rápido**) no
son donaciones en línea y se consultan en **Documentos**.

Cuando abra un CDE que provino del formulario, en su detalle aparecerá la etiqueta **«Datos del
donante verificados en el formulario de donación»**, que le indica que el documento y la dirección
fueron capturados y validados por el propio donante en el formulario, no tomados del aviso de pago.

**El enlace de pago fijo sigue funcionando.** Si un donante paga por el enlace estático de siempre
(sin pasar por /donar), el comprobante se emite igual, tomando los datos disponibles del aviso de
pago de Wompi. Esas donaciones también aparecen en la sección **Donaciones**, con su CDE.

**Donantes en Estados Unidos (NO reciben CDE — es intencional).** La puerta **EE. UU.** y el caso
«Resido en el extranjero» + **Estados Unidos** usan Stripe en la cuenta 501(c)(3) estadounidense
conectada. El donante elige **Tipo de entrega** (**Diezmo** u **Ofrenda**) y **Frecuencia** (**Única** o
**Mensual**), revisa el monto y continúa a Stripe Embedded Checkout en español. La selección llega a la
Checkout Session y Stripe debe confirmarla por webhook firmado antes de que la aplicación la considere
registrada.
Stripe muestra solamente los métodos habilitados y elegibles para esa persona; las opciones pueden
variar por dispositivo, ubicación, monto y frecuencia. Los métodos de financiamiento BNPL deben
permanecer desactivados en la configuración de Stripe.

Estas entregas **no pasan por Wompi, no crean un intento Wompi, no aparecen en la lista fiscal de
Exportar y no emiten ningún CDE salvadoreño.** El sistema confirma el evento firmado de Stripe, guarda
la entrega en su historial separado y envía por correo un acuse 501(c)(3) con nombre legal, EIN, tipo,
frecuencia, fecha, monto y declaración de bienes/servicios. Una entrega mensual puede administrarse desde
el botón **«Administrar mi entrega mensual»** de la página de confirmación. Si un donante pregunta por
su CDE, explique que su entrega se registró en EE. UU. y que su acuse estadounidense llega por correo;
no intente emitirle un CDE manualmente.

En **Exportar**, el ADMIN verá dos carriles: **El Salvador — CDE** conserva los dossiers salvadoreños;
**EE. UU. — Stripe** muestra la **Constancia anual de donaciones — EE. UU.** por donante y en lote. La
constancia se calcula sobre entregas Stripe liquidadas en el año de la organización, netas de reembolsos.
No sustituye ni debe llamarse CDE. Una fila sin correo puede revisarse, pero no enviarse; una constancia
corregida tras un reembolso conserva su propio historial. Si el sistema informa un resultado de envío
desconocido (**en revisión** o **no se pudo confirmar el envío**), o dice **omitida** o **con otro envío en curso o sin confirmar** y el donante no la
tiene, el correo pudo haber llegado o no: no la envíe por su cuenta. Contacte a soporte para conciliar primero
con el proveedor de correo; el procedimiento está en
[«Constancia anual sin resultado conocido»](stripe-us-giving.md#constancia-anual-sin-resultado-conocido).

La configuración técnica, eventos de webhook, prueba sandbox y handoff live están en
[`docs/stripe-us-giving.md`](stripe-us-giving.md).

**Solo Propietario — configuración Stripe.** En **Configuración → Stripe EE. UU.**, `Configurado`
significa que el runtime tiene un valor, no que Stripe lo haya verificado. La salud del webhook muestra
solo el último evento seguro; «Verificado por último evento procesado» requiere que ese evento haya sido
procesado y coincida con el ambiente. El propietario puede escribir reemplazos para las claves, IDs,
identidad estadounidense y zona horaria; los valores sensibles nunca se muestran. La rotación del secreto
de webhook se hace preparando el secreto siguiente, verificando un evento compatible y promoviendo o
cancelando de forma explícita. Si la promoción falla o su resultado es desconocido, no borre ni repita
el cambio hasta que soporte concilie el estado. Payment Method Configuration, Billing Portal y la exclusión
de BNPL se administran en Stripe Dashboard, no desde el panel de esta aplicación.

> **Nota técnica (para quien instala):** la página /donar necesita dos secretos nuevos,
> `WOMPI_CLIENT_ID` y `WOMPI_CLIENT_SECRET`, que se obtienen del panel de Wompi en **Datos del
> negocio** y se configuran con
> `node scripts/run-private-wrangler.mjs secret put WOMPI_CLIENT_ID --env staging|production`
> (y lo mismo para `WOMPI_CLIENT_SECRET`). El enlace de pago fijo no los necesita. Si algo en esta
> sección no funciona, contacte a soporte técnico.

---

## 4. CDE rápido para donaciones en persona

Para una donación recibida en efectivo o fuera de Wompi, use el panel **CDE rápido** que
aparece arriba en la sección **Documentos** (requiere rol Operador o superior):

1. Complete **Monto**, **Nombre o razón social**, el tipo y número de **Documento** del
   donante y, si lo tiene, **Correo** y **Teléfono**.
2. Pulse **Generar**. El sistema transmite el CDE al Ministerio de Hacienda y, si hay
   correo, lo envía al donante.

Si necesita editar campos avanzados (dirección, tipo de donación, unidad de medida, etc.),
pulse **CDE avanzado** y revise cada paso antes de generar.

---

## 5. Qué significa cada estado

Cada CDE muestra una etiqueta de color con su estado:

| Estado | Significado |
|---|---|
| **Pendiente** | Recién recibido; aún no se ha firmado ni transmitido. |
| **Firmado** | Firmado localmente, a la espera de transmitir a Hacienda. |
| **Transmitido** | Enviado a Hacienda; esperando respuesta. |
| **Aceptado** | Hacienda lo selló. Es el estado correcto y final. |
| **Rechazado** | Hacienda no lo aceptó. Aparecerá en **Fallos**. |
| **En trámite** | Hacienda no estaba disponible al emitir. El donante ya recibió su comprobante **transitorio** y el sistema reintenta la transmisión cada 15 minutos (sección 7). |
| **Contingencia** | Estado histórico del modelo anterior; ya no se emite en contingencia (sección 7). |
| **Fallido** | Ocurrió un error en el proceso. Aparecerá en **Fallos**. |
| **Invalidado** | El CDE fue anulado ante Hacienda con un evento firmado. |

---

## 6. Cuando aparece algo en Fallos

La sección **Fallos** reúne varias situaciones distintas:

- Una tarjeta **CDE NO CREADO** significa que el pago de Wompi sí llegó, pero el error
  ocurrió antes de crear el CDE. No es un CDE **Fallido** ni **Rechazado**: todavía no
  existe un comprobante que Hacienda pueda aceptar o rechazar. Si el error corresponde
  a datos del donante, pulse **Corregir y reintentar**; el sistema conserva el pago y
  cualquier número que ya hubiera reservado.
- Un CDE **Fallido** ya existe, pero tuvo un error durante el proceso. Un CDE
  **Rechazado** también existe y Hacienda respondió que no lo aceptaba. Para estos casos,
  seleccione el documento en la lista y use el panel de detalle a la derecha. Cuando el
  rechazo corresponde a datos del receptor, **Corregir y reintentar** preserva el CDE
  rechazado como evidencia y crea un nuevo intento fiscal con identificadores nuevos.
- Un CDE **Firmado** o **Pendiente** aparece aquí cuando su mensaje agotó los reintentos
  automáticos antes de empezar a enviarlo a Hacienda. El sistema ya no lo enviará solo. Si está
  **Firmado**, pulse una sola vez **Reintentar DTE**; si está **Pendiente**, o si vuelve a
  aparecer, anote el código de generación y contacte a soporte técnico. Los pasos de soporte para
  uno **Pendiente** están en
  [Sending a CDE that is still PENDING](fiscal-claim-reconciliation.md#sending-a-cde-that-is-still-pending).
- Un CDE **Aceptado** también aparece aquí cuando el comprobante fiscal quedó correcto
  pero su correo falló o quedó con resultado incierto. La fila muestra **Correo fallido**
  cuando el proveedor confirmó un fallo y **Correo por revisar** cuando el sistema no
  puede confirmar si el proveedor lo aceptó. El detalle explica si el envío se puede
  intentar otra vez con seguridad o necesita revisión.
- Un CDE **Invalidado** aparece aquí con **Aviso por revisar** cuando el donante quizá no
  recibió el aviso de su invalidación y el sistema ya no lo enviará por su cuenta. El detalle
  dice qué hacer. Sale de la lista cuando el aviso queda registrado como enviado. Vea la
  sección 8.

En una tarjeta **CDE NO CREADO**, **Número reservado** significa que el sistema apartó ese
número para crear el mismo comprobante al reintentar; no significa que el CDE ya fue
emitido ni aceptado. **Número aún no asignado** significa que el error ocurrió antes de
reservarlo. No emita otro CDE para sustituir esa tarjeta.

### Corregir datos fiscales y reintentar

El formulario **Corregir y reintentar** permite cambiar únicamente estos datos del
receptor: tipo y número de documento, NRC, nombre o razón social, actividad económica y
su descripción, correo, teléfono, domicilio fiscal, país, departamento, municipio,
distrito y dirección completa.

No permite cambiar el monto, el tipo de donación, los datos del pago Wompi, el emisor, el
ambiente, las fechas, el número de control, el código de generación, el sello, la forma de
pago ni la referencia del pago. Si el rechazo menciona uno de esos datos protegidos, vaya
a **Configuración** o contacte a soporte técnico.

Revise los campos, haga al menos un cambio válido y pulse una sola vez **Guardar y
reintentar**. El sistema guarda la corrección primero y luego la coloca en cola. Cerrar la
ventana o perder la conexión después de pulsar no autoriza a crear otro intento: vuelva a
cargar **Fallos** para ver **Corrección en cola** o **Procesando corrección**.

Si Hacienda no está disponible en ese momento, el CDE corregido queda **En trámite** y sale
de **Fallos**. En **Auditoría** verá **Corrección fiscal fallida** con el aviso de que el
sistema lo enviará automáticamente. **No haga nada más:** la corrección ya está en el CDE
(sección 7).

Si aparece **Revisión necesaria**, Hacienda pudo haber recibido el intento, pero el
sistema no pudo confirmar su respuesta. **No vuelva a pulsar Guardar y reintentar, no use
Reintentar DTE y no cree otro CDE.** Anote el código de generación y escale a soporte
técnico para conciliación fiscal.

Después de instalar esta función, los fallos y rechazos que ya existían antes del
despliegue no se corrigen ni se reintentan automáticamente. Cada registro anterior debe
revisarse manualmente en **Fallos**; use la corrección guardada solo cuando el mensaje
identifique un dato editable del receptor.

Para un CDE **Fallido**, **Rechazado** o con fallo de correo:

- Pulse **Reintentar DTE** únicamente para un fallo local o temporal que la pantalla
  identifique como reintentable. Un CDE **Rechazado** por datos del receptor debe usar
  **Corregir y reintentar**; no retransmita el mismo contenido rechazado.
- Si el correo al donante falló pero el CDE está **Aceptado**, corrija el correo con el
  lápiz junto a **Correo de envío** si hace falta y pulse **Reenviar ahora** dentro del
  aviso rojo. Púlselo una sola vez; si el sistema no puede confirmar el resultado
  anterior, el botón queda bloqueado para evitar dos correos y pide revisión manual.
  No intente sortear un aviso **Correo por revisar** con otro navegador o usuario.
- **Reenviar correo** no está disponible mientras Hacienda no haya aceptado el CDE, salvo si
  está **En trámite**: todavía no hay un comprobante que enviar. Corrija o reintente el CDE; el
  comprobante sale solo cuando Hacienda lo acepta. Tampoco está disponible si el CDE no tiene
  correo: agréguelo con el lápiz junto a **Correo de envío**.

**Cuándo escalar a soporte técnico:** si un mismo CDE sigue en **Fallido** o **Rechazado**
después de un reintento seguro, o si el mensaje de error menciona credenciales, firma o
certificado, no siga reintentando: contacte a soporte técnico (ver pie de página) e
indíquele el **Código de generación** del documento. Para un **CDE NO CREADO**, si el
mismo error de validación se repite después de **Guardar y reintentar**, no siga pulsando
el botón: contacte a soporte y comparta el error exacto de la tarjeta y el **Número
reservado**, si aparece.

---

## 7. Qué significa un CDE «En trámite»

Cuando Hacienda no está disponible, el sistema **no detiene el servicio**: firma el CDE de
forma normal, lo deja **En trámite** y **envía de inmediato al donante su comprobante
transitorio** por correo (el PDF indica sello «TRANSITORIO» y el mensaje aclara que es
provisional). Después, el sistema **reintenta la transmisión automáticamente cada 15
minutos**; cuando Hacienda responde y sella el CDE, el donante recibe un **segundo correo
con el comprobante definitivo** (con Sello de Recepción). El donante recibe dos correos:
es el comportamiento esperado, no un error.

**No cunda el pánico ni haga nada:** los reintentos son automáticos. Si Hacienda tarda más
de una hora, llegará una alerta operativa («Hacienda no disponible») a modo informativo.
Si al reintentar Hacienda **rechaza** el CDE, este pasa a **Fallos** y se maneja como
cualquier rechazo (sección 6).

**¿Y la sección Contingencia?** Quedó como **historial de solo lectura**. La normativa no
contempla contingencia para el CDE (la tabla de validaciones del evento de contingencia —
campo 35 — no admite el tipo 15), así que el sistema ya no abre periodos ni transmite
lotes de contingencia; los periodos antiguos siguen visibles para consulta. Si allí queda
algún CDE del modelo anterior sin sello, contacte a soporte técnico para reemitirlo.

### Resultado fiscal pendiente de conciliación

Esta advertencia significa que Hacienda pudo haber recibido una transmisión aunque la
respuesta no llegó al sistema. **No reintente, invalide ni reenvíe ese CDE.** Los botones y
las exportaciones que dependen de un estado fiscal definitivo quedan bloqueados para evitar
una segunda operación legal o un comprobante incorrecto. Anote el código de generación y
contacte a la persona que despliega la aplicación; debe seguir el procedimiento técnico
de [conciliación fiscal](fiscal-claim-reconciliation.md) con evidencia oficial de MH.

Si pasa una hora sin resultado, el CDE aparece en **Fallos** con la etiqueta **Resultado por
conciliar**, **Corrección por conciliar** si se enviaba una corrección, o **Invalidación por
conciliar** si se invalidaba, y llega un correo de alerta, que se repite una vez al día hasta
conciliarlo.

Si Hacienda confirma que no recibió el CDE, quien hizo la conciliación le avisará que ya puede
enviarlo. El CDE ya no aparece en **Fallos**: búsquelo por su código de generación y pulse una sola
vez **Reintentar DTE**. Si está **En trámite**, no haga nada: el sistema lo envía solo.

---

## 8. Cómo y cuándo invalidar un CDE

Se invalida un CDE cuando la donación no debía comprobarse (por ejemplo, un dato equivocado
o una operación que se deja sin efecto). Reglas importantes:

- Solo se puede invalidar un CDE **Aceptado** y con **Sello**.
- Hay una **ventana legal**: hasta el **décimo día hábil del mes siguiente** al sello. El
  panel muestra el tiempo restante y bloquea el botón cuando la ventana cierra.
- Cuando Hacienda acepta la invalidación, **el donante recibe automáticamente un aviso por
  correo**. Si el correo no sale, el sistema lo reintenta durante 24 horas: no lo envíe por
  su cuenta. Si el resultado queda en duda o el plazo se agota, el CDE aparece en **Fallos**
  con **Aviso por revisar** y llega la alerta **Aviso de invalidación pendiente de
  revisión**. Solo entonces le toca a una persona.
- **Para enviar ese aviso, abra el CDE y pulse una sola vez Reenviar aviso.** El sistema lo
  registra y, si estaba en **Fallos** con **Aviso por revisar**, sale de la lista. Si responde
  que ya está en curso, no insista: el sistema lo está enviando. Si el aviso no salió, vuelva
  a abrir el CDE más tarde: el sistema puede haberlo enviado, porque lo reintenta 24 horas.
- Si no se sabe si el aviso llegó, **Reenviar aviso** queda bloqueado para no enviarlo dos
  veces. Pida a soporte que lo revise con el proveedor de correo y lo registre
  ([cómo revisarlo y registrarlo](fiscal-claim-reconciliation.md#sending-an-invalidation-notice-by-hand)).
- **No envíe el aviso por otro medio sin revisar antes su estado con soporte:** el donante
  podría recibirlo dos veces. Las invalidaciones que soporte concilió con Hacienda no aparecen
  en **Fallos**; de ese aviso se encarga soporte.

Para invalidar: seleccione el CDE, pulse **Invalidar** y, en la ventana **Confirmar
invalidación**, elija el **Tipo de invalidación**:

- **2 - Rescindir la operación (dejar sin efecto el CDE)**: para dejar sin efecto la
  donación.
- **1 - Error en datos, con CDE de reemplazo ya emitido**: úselo solo si **primero** emitió
  el CDE correcto de reemplazo; deberá indicar su **Código de generación**.

Escriba el **Motivo** y pulse **Confirmar invalidación**. Esta acción no se puede deshacer
desde el panel.

---

## 9. Los correos de alerta

Si en **Configuración → Correo** hay un **Correo para avisos operativos**, esa dirección
recibirá automáticamente avisos cuando algo necesite atención:

| Alerta | Qué significa |
|---|---|
| **Hacienda no disponible** | Hay CDE **En trámite** desde hace más de una hora porque Hacienda no responde. Los donantes ya tienen su comprobante transitorio; el sistema sigue reintentando cada 15 minutos. |
| **CDE sin resultado de Hacienda** | Un CDE se empezó a enviar a Hacienda hace más de una hora y no hay un resultado registrado; Hacienda pudo haberlo recibido. El sistema no lo reenvía. Siga **Resultado fiscal pendiente de conciliación** (sección 7). |
| **Corrección de CDE sin enviar a Hacienda** | Una corrección lleva más de una hora sin terminar y todavía no se ha enviado a Hacienda. No la repita: anote el código de generación y contacte a la persona que despliega la aplicación. |
| **Invalidación de CDE sin resultado de Hacienda** | Una invalidación se empezó a enviar hace más de una hora y no hay un resultado registrado; Hacienda pudo haberla recibido. No la repita. Siga **Resultado fiscal pendiente de conciliación** (sección 7). |
| **Invalidación de CDE sin enviar a Hacienda** | Una invalidación quedó a medias y no se envió a Hacienda; el CDE sigue siendo válido. Anote el código de generación y contacte a la persona que despliega la aplicación. |
| **CDE aceptado sin terminar** | Hacienda aceptó el CDE hace más de una hora, pero el sistema no ha podido terminar su proceso y es posible que el donante no haya recibido su comprobante. El CDE es válido: no emita otro. Aparece en **Fallos** con **Comprobante por completar**; si sigue allí, anote el código de generación y contacte a la persona que despliega la aplicación. La alerta se repite una vez al día. |
| **Mensaje de emisión agotó reintentos** | El caso agotó sus intentos automáticos. Si corresponde a un evento o pago de Wompi sin documento, abra **Fallos → CDE NO CREADO**, revise el error exacto guardado (sin datos sensibles) y pulse **Reintentar creación**. Si corresponde a un CDE avanzado o ya existente, abra ese CDE fallido en **Fallos** y revise el error del documento. En ambos casos, si el mismo error de validación se repite, contacte a soporte en vez de seguir reintentando. |
| **Evento Wompi sin procesar** | Un pago de Wompi quedó estancado; el sistema intenta recuperarlo, pero conviene revisarlo. |
| **Certificado del firmador por vencer** | El certificado de firma de Hacienda está por vencer (avisos a 30, 14 y 3 días). Coordine su renovación con soporte técnico. |
| **Aviso de invalidación pendiente de revisión** | Hacienda aceptó la invalidación, pero el aviso al donante no pudo enviarse o no se sabe si llegó. El correo dice qué hacer, y el CDE queda en **Fallos** con **Aviso por revisar** aunque no haya correo de alertas. |

Para configurar o cambiar esa dirección (rol Propietario): vaya a **Configuración → Correo**,
escriba el correo en **Correo para avisos operativos** y pulse **Guardar correo de alertas**.

El sistema evita repetir un aviso ya confirmado; si no puede confirmar si el proveedor lo aceptó,
deja el caso para revisión técnica en vez de enviarlo otra vez automáticamente. La excepción es
**Aviso de invalidación pendiente de revisión**: si el proveedor no confirma la alerta, el sistema
la repite cada hora durante un día y después una vez al día, hasta que una quede confirmada. Por eso
puede llegar más de una vez.

Además del correo, soporte supervisa cada incidente en **Workers Observability** de Cloudflare con
el evento `operational_alert` y recibe la notificación mediante una política de **Cloudflare
Notifications**. Esa ruta es independiente del correo de la aplicación; si necesita atención
operativa, contacte a soporte para que revise ambas señales.

Configuración técnica durable para **staging**:

1. Guarde una consulta con los filtros `$metadata.service = "diezmossv-staging-example"` y
   `event = "operational_alert"`.
2. Configure la alerta para disparar cuando el conteo sea mayor que cero y volver a
   **NORMAL** cuando la ventana quede vacía.
3. Enlace la política de Notifications `workers_observability_alert` al correo operativo para
   los estados **FIRING_FAILED** y **NORMAL**.
4. Use la prueba sintética de la política para comprobar únicamente el enrutamiento del correo.
   Esa prueba no demuestra que Workers Logs haya ingerido el evento ni que la alerta real haya
   entrado en **FIRING**; confirme ambos estados por separado en Observability.

---

## 10. Exportar el F960

Para el informe **F960** y control interno, use la sección **Exportar** (rol Administrador o
superior):

1. Elija el rango con **Desde** y **Hasta**.
2. Verá una vista previa con el número de registros y el total.
3. Pulse **Descargar CSV** para el archivo del F960, o **XLSX de inspección** para una
   hoja de cálculo más detallada.

Solo se incluyen los CDE **Aceptados** del periodo elegido.

---

## 11. Revisión mensual (2 minutos)

Una vez al mes, dedique un par de minutos a confirmar que todo está en orden:

- [ ] **Fallos** está vacío (o cada caso ya fue reintentado/escalado).
- [ ] No hay CDE **En trámite** con más de un día (si los hay, Hacienda lleva mucho tiempo
      sin responder: contacte a soporte técnico).
- [ ] En **Configuración**, sección **Firmador del Ministerio de Hacienda**, el certificado
      aparece vigente (en verde), no por vencer.
- [ ] La exportación mensual de retención se completó (si tiene dudas, confírmelo con
      soporte técnico).

---

### Soporte técnico

Ante cualquier error que no se resuelva reintentando, o mensajes sobre credenciales, firma o
certificados, contacte a soporte técnico:

**[ Soporte técnico: agregar nombre, correo y teléfono de contacto ]**
