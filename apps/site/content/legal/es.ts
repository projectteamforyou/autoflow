import { sec, type Privacy, type Terms } from "../types.js";

export const privacy: Privacy = {
  seo: {
    title: "Política de privacidad — AutoFlow",
    description: "Cómo trata AutoFlow tus datos: procesamiento local, cuenta opcional, sincronización cifrada de extremo a extremo, sin anuncios ni venta de datos.",
  },
  h1: "Política de privacidad",
  intro:
    "AutoFlow está diseñado para funcionar primero en tu dispositivo. Esta política explica, con palabras sencillas, qué información tratan las apps de AutoFlow para Windows y Android, la app web de AutoFlow y este sitio, por qué, durante cuánto tiempo y qué derechos tienes.",
  sections: {
    controller: sec(
      "1. Responsable del tratamiento",
      "El responsable del tratamiento de los datos personales procesados a través de AutoFlow es **ProjectTeamForYou** (프로젝트팀포유; representante: Yusang Lee; número de registro comercial: 495-25-02209; número de informe de negocio de venta por correspondencia: 제2026-경북봉화-0037호; 1166-68 Yebong-ro, Sangun-myeon, Bonghwa-gun, Gyeongsangbuk-do, República de Corea; teléfono: +82-70-7620-7256). Nuestro responsable de privacidad es Yusang Lee (representante). Puede contactarnos, incluyendo a nuestro responsable de privacidad, en {email}.",
    ),
    summary: sec("2. En pocas palabras", [
      "Tus flujos, grabaciones, perfiles de Keyforge y registros de ejecución se guardan y procesan en tu dispositivo.",
      "La cuenta es opcional. Si creas una, guardamos tu correo electrónico y un hash de tu contraseña.",
      "La sincronización está cifrada de extremo a extremo. Nuestro servidor guarda texto cifrado que no podemos leer.",
      "Las claves de IA se quedan cifradas en tu dispositivo y solo se envían al proveedor de IA que elijas; pasan por nuestro relay opcional únicamente si lo activas.",
      "Sin anuncios, sin cookies de rastreo, sin perfiles analíticos y sin venta de datos personales.",
    ]),
    local: sec(
      "3. Datos que se quedan en tu dispositivo",
      "Los flujos, variables, grabaciones, capturas usadas para buscar imágenes, resultados de OCR, perfiles de Keyforge, registros de Ledger, ajustes y conversaciones de Copilot se crean y procesan localmente. No nos llegan salvo que los sincronices, publiques o compartas de forma expresa como se describe más abajo.",
      "Puedes borrarlos cuando quieras eliminando el elemento, borrando los datos de la app o desinstalándola.",
    ),
    account: sec(
      "4. Cuenta opcional",
      "Si creas una cuenta, tratamos:",
      ["tu dirección de correo electrónico, para identificar tu cuenta, iniciar sesión y enviarte mensajes esenciales del servicio (por ejemplo, para restablecer la contraseña);", "un hash de la contraseña generado con un algoritmo moderno, unidireccional y con sal: nunca guardamos ni vemos la contraseña;", "el tipo de uso que elijas (personal o laboral) y, si tienes una licencia Business, su fecha de fin, sus claves y tus pedidos;", "tokens de sesión, la fecha de creación y el idioma de la cuenta y, de cada dispositivo conectado, su nombre, plataforma, versión de la app, identificador del navegador o de la app y última actividad, para mantener el servicio seguro."],
      "Usamos esta información solo para prestar la cuenta y la sincronización. No enviamos correos de marketing.",
    ),
    sync: sec(
      "5. Sincronización cifrada de extremo a extremo",
      "Con la sincronización activada, cada flujo se cifra en tu dispositivo con AES-GCM y una clave que nunca sale de tus dispositivos en forma legible. Nuestro servidor solo guarda el texto cifrado y los metadatos técnicos necesarios: identificador del elemento, número de revisión, hash del contenido, tamaño y marcas de tiempo.",
      "No podemos leer, analizar ni recuperar el contenido de los flujos sincronizados. Si pierdes el acceso a todos tus dispositivos y a tu clave de cifrado, los datos cifrados no se pueden restaurar.",
      "Si eliges «Recordar en este dispositivo», la clave en sí (no tu frase de acceso) se guarda en el almacenamiento de la app en ese dispositivo, de forma que no se puede extraer, para que la sincronización funcione sola. Se borra al cerrar sesión o al desactivar esta opción.",
    ),
    atlas: sec(
      "6. Plantillas públicas de Atlas",
      "Si publicas una plantilla en Atlas, la plantilla, su descripción, el nombre visible que elijas y la fecha de publicación pasan a ser públicos. Antes de publicarla, el servidor la valida, busca errores y le asigna una etiqueta de riesgo. Las valoraciones y denuncias que envíes se guardan con tu cuenta para evitar abusos. Añadir la plantilla de otra persona solo se cuenta; la app no envía tu cuenta al hacerlo.",
      "Puedes retirar tus plantillas cuando quieras. Las copias que otras personas ya hayan descargado permanecen en sus dispositivos.",
    ),
    share: sec(
      "7. Enlaces y archivos compartidos",
      "Un enlace o archivo exportado contiene el propio flujo, comprimido y codificado, junto con un hash de su contenido. Cualquiera que tenga el enlace o el archivo puede leer el flujo, así que no compartas flujos con secretos. Al abrir un enlace, el flujo se decodifica en el navegador o la app de quien lo recibe.",
    ),
    ai: sec(
      "8. Copilot y tus claves de IA",
      "Copilot funciona con el proveedor de IA que elijas (por ejemplo, un servicio compatible con OpenAI, Anthropic o un modelo local como Ollama o LM Studio). Tu clave de API se guarda únicamente en tu dispositivo y cifrada (clave WebCrypto no extraíble en el navegador, Administrador de credenciales de Windows, Android Keystore).",
      "Las instrucciones y el contexto que apruebes se envían directamente desde tu dispositivo a ese proveedor. De forma predeterminada, nada pasa por nuestros servidores. Si activas el relay opcional de AutoFlow (desactivado por defecto), las solicitudes pasan por nuestro servidor de camino al proveedor; no guardamos ni registramos tu clave ni el contenido. Antes de enviar, Copilot muestra qué se enviará y adónde. Lo que reciba el proveedor se rige por su propia política de privacidad. En el modo solo local, las llamadas externas están bloqueadas.",
    ),
    android: sec(
      "9. Android: información sobre el servicio de accesibilidad",
      "AutoFlow para Android usa la API AccessibilityService de Android porque es la única forma que Android ofrece para que una app realice toques, deslizamientos y acciones globales en tu nombre. La usamos para:",
      ["realizar los gestos y acciones globales (como Atrás o Inicio) de los flujos que ejecutas;", "leer el texto y la disposición de la ventana en primer plano, para encontrar el elemento o campo de texto de un paso o mientras grabas un flujo;", "detectar qué app está en primer plano, para los disparadores por app y los perfiles de teclas que configuraste y para no actuar en pantallas protegidas como la de bloqueo;", "recibir las pulsaciones de un teclado físico, solo si configuraste atajos o reasignaciones de teclas, y ver el texto que escribes solo mientras grabas un flujo, para añadirle un paso de escritura."],
      "El servicio **no** recopila, guarda, comparte ni transmite datos personales o sensibles, no registra lo que escribes fuera de una grabación que tú inicies, no lee campos de contraseña y no se usa con fines publicitarios. Está desactivado hasta que lo actives y puedes desactivarlo en cualquier momento en Ajustes › Accesibilidad. AutoFlow también pide el permiso de superposición (para el botón flotante de parada) y el de notificaciones (para mostrar el estado de ejecución); ambos los controlas tú.",
      "Algunas funciones opcionales piden más, y solo cuando las usas: la **captura de pantalla** (primero el diálogo de consentimiento de Android y luego una notificación de «captura de pantalla activa» con Detener) permite que las comprobaciones de píxeles, la búsqueda de imágenes, la coincidencia de escenas y el texto en pantalla (OCR) vean la pantalla; las imágenes se analizan en tu teléfono y nunca se nos envían. El **acceso a notificaciones** permite que los disparadores de notificación que configures comprueben la app, el título y el texto de las notificaciones nuevas en tu teléfono; nada se guarda ni se transmite. Las **alarmas exactas** mantienen puntuales las programaciones. El reconocimiento de texto usa Google ML Kit a través de los servicios de Google Play: la imagen se procesa en tu teléfono, pero Google puede recopilar datos técnicos, como el modelo del dispositivo, la versión de la app, un identificador de instalación y métricas de rendimiento, con fines de diagnóstico y análisis de uso.",
    ),
    windows: sec(
      "10. Windows: información sobre los hooks de entrada",
      "Para ofrecer atajos globales, la reasignación de Keyforge y la grabadora, AutoFlow para Windows instala hooks de teclado y ratón de bajo nivel mientras esas funciones están activas. Los eventos de entrada se procesan en la memoria de tu PC para detectar tus atajos y reasignaciones; no se registran y nunca se transmiten.",
      "La grabadora solo captura entradas mientras está activa y su indicador es visible. El texto escrito en campos de contraseña se oculta en las grabaciones.",
      "Gestos del ratón: mientras están activados, un hook de ratón de bajo nivel vigila solo el botón que elegiste y reconoce la dirección del trazo en memoria. Las trayectorias del puntero nunca se guardan ni se envían; solo se conservan en tu PC los nombres de los últimos gestos reconocidos para resolver problemas, y el hook se elimina al cerrar AutoFlow o desactivar los gestos.",
    ),
    website: sec(
      "11. Este sitio y la app web",
      "No usamos cookies de rastreo, píxeles publicitarios ni analítica de terceros. El sitio guarda tu elección de tema e idioma, y tu respuesta a la pregunta «¿uso personal o laboral?» antes de descargar, en el almacenamiento local del navegador, que nunca sale de tu dispositivo. La app web guarda tus flujos en el almacenamiento del navegador (IndexedDB). Para mejorar el servicio, el sitio web y las apps solo envían recuentos de uso anónimos (visitas, personas en línea, descargas, recuentos por paso como primera apertura, primer flujo, primera ejecución y regreso, y la duración de una visita por rangos), guardados como totales diarios. Usan solo un número temporal aleatorio por pestaña y nunca guardan con ellos un nombre, correo, cuenta, dirección IP ni identificador de dispositivo.",
      "Nuestro proveedor de alojamiento trata datos técnicos como la dirección IP, el tipo de navegador y la URL solicitada para servir las páginas y protegerlas de ataques. Estos registros se conservan poco tiempo y solo con fines de seguridad.",
    ),
    noSale: sec(
      "12. Sin anuncios ni venta de datos",
      "AutoFlow no contiene publicidad. No vendemos, alquilamos ni compartimos información personal para publicidad comportamental entre contextos, y no creamos perfiles sobre ti.",
    ),
    processors: sec(
      "13. Proveedores de servicios",
      "Trabajamos con pocos proveedores que tratan datos por cuenta nuestra con obligaciones contractuales de confidencialidad y seguridad:",
      ["**Cloudflare, Inc.**: alojamiento del sitio y de la app web, distribución de contenido y protección frente a ataques;", "**Railway Corporation**: alojamiento de la API y la base de datos de AutoFlow (datos de cuenta, datos de sincronización cifrados, Atlas).", "**Resend, Inc.**: envío de los correos de la cuenta (verificación de dirección, restablecimiento de contraseña, avisos de seguridad, confirmación de compra); recibe tu dirección de correo y el contenido de esos correos.", "Las descargas se ofrecen desde nuestro servidor de descargas en **Cloudflare** (dl.autoflowmacro.com: instaladores de Windows y APK de Android) y a través de **Google Play** (Android), que trata tus datos según su propia política de privacidad.", "**PortOne** (Korea PortOne Inc.) y **NHN KCP Corp.**: pagos con tarjeta en wones coreanos del plan Business; **PayPal**: pagos en otras monedas. Reciben los datos de pago que introduces en sus páginas; nosotros recibimos el resultado del pago (importe, estado, ID de pago y el correo de tu cuenta) y, según el proveedor, el nombre y el correo del pagador, nunca el número completo de tu tarjeta."],
    ),
    transfers: sec(
      "14. Transferencias internacionales",
      "Nuestros proveedores pueden tratar datos en Estados Unidos y en otros países distintos del tuyo. Cuando la ley lo exige, aplicamos garantías adecuadas como las Cláusulas Contractuales Tipo de la Comisión Europea y el Addendum de transferencias internacionales del Reino Unido, e informamos de las transferencias según exigen las leyes de Corea y Japón. Los flujos sincronizados se cifran antes de salir de tu dispositivo.",
    ),
    retention: sec("15. Cuánto tiempo conservamos los datos", [
      "Datos de la cuenta: mientras exista la cuenta.",
      "Datos de sincronización cifrados: hasta que borres el elemento o la cuenta.",
      "Tras borrar la cuenta: se eliminan de los sistemas activos de inmediato y de las copias de seguridad en un máximo de 30 días.",
      "Plantillas de Atlas: hasta que las retires o borres tu cuenta; las denuncias por abuso, hasta un año.",
      "Registros de seguridad: hasta 30 días, salvo que se necesiten más para investigar un incidente concreto.",
      "Registros de pago (pedidos del plan Business): 5 años, según exige la Ley coreana de Protección del Consumidor en el Comercio Electrónico —también tras eliminar la cuenta— y después se eliminan.",
    ]),
    rights: sec(
      "16. Tus derechos",
      "Según dónde vivas, tienes derecho a acceder, rectificar, suprimir y exportar (portabilidad) tus datos personales, a limitar su tratamiento u oponerte a él y a retirar tu consentimiento en cualquier momento. Puedes exportar todos tus flujos desde la app cuando quieras y borrar tu cuenta en los ajustes. Para cualquier otra solicitud, escribe a {email}. Respondemos en un máximo de 30 días y podemos pedirte que verifiques tu identidad. Nunca te trataremos de forma diferente por ejercer tus derechos.",
    ),
    gdpr: sec(
      "17. Espacio Económico Europeo y Reino Unido (RGPD / UK GDPR)",
      "Tratamos los datos de cuenta y sincronización para ejecutar nuestro contrato contigo (art. 6.1.b), los registros de seguridad y la prevención de abusos por nuestro interés legítimo en mantener el servicio seguro (art. 6.1.f) y cualquier elemento opcional con tu consentimiento (art. 6.1.a), que puedes retirar cuando quieras. Tienes derecho a presentar una reclamación ante tu autoridad de protección de datos (en España, la AEPD) o ante la ICO del Reino Unido.",
    ),
    pipa: sec(
      "18. República de Corea (PIPA)",
      "Datos recogidos: correo electrónico y hash de contraseña (necesarios para la cuenta), datos de sincronización cifrados y registros del servicio. Finalidad: gestión de la cuenta, sincronización y seguridad. Conservación y destrucción: según la sección 15; los archivos electrónicos se eliminan de forma irrecuperable. No cedemos datos personales a terceros salvo lo descrito en esta política o lo exigido por ley; los encargados y las transferencias al extranjero figuran en las secciones 13 y 14. Responsable de privacidad: ProjectTeamForYou, {email}.",
      "También puedes acudir al Centro de Denuncias de Infracciones de Información Personal (privacy.kisa.or.kr, teléfono 118) o al Comité de Mediación de Conflictos de Información Personal (www.kopico.go.kr, 1833-6972).",
    ),
    appi: sec(
      "19. Japón (APPI)",
      "Usamos la información personal solo para los fines indicados en esta política y no la facilitamos a terceros sin consentimiento salvo en los casos que permite la ley. Los proveedores que usamos y los países donde se tratan los datos figuran en las secciones 13 y 14. Puedes solicitar la divulgación, corrección, suspensión del uso o eliminación de tus datos escribiendo a {email}.",
    ),
    lgpd: sec(
      "20. Brasil (LGPD)",
      "Tratamos los datos con base en la ejecución del contrato, el interés legítimo y el consentimiento. Puedes ejercer los derechos del artículo 18 de la LGPD —confirmación, acceso, corrección, anonimización, portabilidad, eliminación, información sobre el uso compartido y revocación del consentimiento— escribiendo a nuestro contacto de protección de datos en {email}. También puedes presentar una reclamación ante la ANPD.",
    ),
    ccpa: sec(
      "21. California (CCPA / CPRA)",
      "En los últimos 12 meses hemos recogido identificadores (correo electrónico) y actividad de internet limitada a registros de seguridad, para los fines descritos. No vendemos ni compartimos información personal y no usamos información personal sensible para inferir características. Tienes derecho a saber, eliminar y corregir tu información y a no ser discriminado por ejercer estos derechos. Puedes actuar mediante un agente autorizado; verificaremos las solicitudes antes de atenderlas.",
    ),
    security: sec("22. Seguridad", [
      "cifrado TLS en todo el tráfico de red y cabeceras de seguridad estrictas en nuestros sitios;", "cifrado de extremo a extremo de los flujos sincronizados y cifrado en el dispositivo de las claves de IA;", "hash de contraseñas con sal, limitación de peticiones y protección frente a ataques automatizados;", "acceso con mínimo privilegio a los sistemas de producción y actualizaciones periódicas de dependencias.",
    ], "Ningún sistema es perfectamente seguro. Si una brecha afecta a tus datos personales, te lo notificaremos a ti y a las autoridades según exija la ley."),
    children: sec(
      "23. Menores",
      "AutoFlow no está dirigido a menores de 13 años. Para crear una cuenta debes tener al menos 13 años —o 16 en el EEE y el Reino Unido (o la edad de consentimiento digital inferior que fije tu país; en España, 14) y 14 en Corea—, salvo que tu madre, padre o tutor legal lo consienta. Si sabemos que tenemos la cuenta de un menor sin el consentimiento necesario, la borraremos.",
    ),
    changes: sec(
      "24. Cambios en esta política",
      "Publicaremos cualquier cambio en esta página y actualizaremos la fecha de entrada en vigor. Si un cambio afecta de forma importante a cómo usamos tu información, lo anunciaremos en la app o por correo antes de que se aplique.",
    ),
    contact: sec("25. Contacto", "ProjectTeamForYou · {email}"),
  },
};

export const terms: Terms = {
  seo: {
    title: "Términos del servicio — AutoFlow",
    description: "Las reglas para usar AutoFlow: licencia, uso aceptable, responsabilidad por tus automatizaciones, resultados de IA, plantillas, garantías y ley coreana.",
  },
  h1: "Términos del servicio",
  intro:
    "Estos Términos regulan el uso de AutoFlow: las apps para Windows y Android, la app web, la API de AutoFlow, Atlas y este sitio (en conjunto, el «Servicio»). Léelos, por favor: están escritos para entenderse.",
  sections: {
    agreement: sec(
      "1. Aceptación",
      "El Servicio lo presta **ProjectTeamForYou** («nosotros»). Al instalar, acceder o usar el Servicio aceptas estos Términos y nuestra Política de privacidad. Si no estás de acuerdo, no uses el Servicio.",
    ),
    service: sec(
      "2. El Servicio",
      "AutoFlow te permite crear, ensayar, ejecutar y compartir automatizaciones («flujos») como autoclicks, macros, atajos, reasignación de teclas y rutinas. Las funciones pueden variar según la plataforma. El Servicio es gratis para uso personal; cualquier otro uso requiere licencia Business (Sección 10). Funciones opcionales como la sincronización cifrada requieren cuenta.",
    ),
    eligibility: sec(
      "3. Requisitos y cuentas",
      "Debes tener al menos 13 años para usar el Servicio, o más si lo exige la ley de tu país (16 en el EEE y el Reino Unido, 14 en Corea), salvo que tu madre, padre o tutor legal lo consienta. Eres responsable de proteger tus datos de acceso y tu clave de cifrado, y de la actividad de tu cuenta.",
    ),
    license: sec(
      "4. Licencia",
      "Te otorgamos una licencia personal, mundial, no exclusiva, intransferible y revocable para instalar y usar el Servicio conforme a estos Términos: gratis para uso personal, y para uso no personal solo mientras tengas una licencia Business válida (Sección 10). No puedes vender, sublicenciar ni redistribuir las apps, ni aplicarles ingeniería inversa salvo en lo permitido por la ley.",
    ),
    acceptable: sec(
      "5. Uso aceptable",
      "No debes usar el Servicio para:",
      [
        "saltarse, resolver o burlar CAPTCHAs, verificaciones de identidad, confirmaciones de pago u otras medidas de seguridad;",
        "eludir sistemas antitrampas u obtener ventajas injustas en juegos donde la automatización está prohibida;",
        "incumplir los términos de servicio de apps, juegos o sitios web de terceros;",
        "enviar spam, crear cuentas automáticamente, inflar visitas, votos u otras métricas o cometer fraude;",
        "acceder a sistemas o datos sin autorización, recopilar datos personales sin consentimiento o distribuir malware;",
        "acosar, perjudicar o engañar a otras personas, o hacer cualquier cosa ilegal;",
        "sobrecargar, atacar o interferir con el Servicio o su infraestructura, o abusar de Atlas, las denuncias o las valoraciones.",
      ],
      "Podemos bloquear flujos, plantillas o cuentas que incumplan estas normas.",
    ),
    responsibility: sec(
      "6. Tú respondes de tus automatizaciones",
      "Tú decides qué hacen tus flujos y dónde se ejecutan. Eres responsable de los flujos que creas, importas, ejecutas y compartes, y de sus consecuencias, incluidas las acciones en apps de terceros, compras, mensajes enviados, datos modificados y restricciones de cuenta impuestas por otros. Prueba los flujos nuevos o importados en Practice Canvas, revisa su puntuación de seguridad y ten Halt siempre a mano.",
    ),
    ai: sec(
      "7. Copilot y resultados de IA",
      "Copilot usa el proveedor de IA que tú eliges y configuras con tu propia clave o un modelo local. Los resultados de la IA pueden ser erróneos, incompletos o inseguros. Los borradores se validan y puntúan, pero debes revisar cada uno antes de guardarlo o ejecutarlo. El uso del proveedor se rige por sus propios términos y los costes que cobre corren de tu cuenta.",
    ),
    content: sec(
      "8. Tu contenido, plantillas y moderación",
      "Conservas todos los derechos sobre los flujos y demás contenido que creas. Al publicar una plantilla en Atlas, nos concedes una licencia mundial, gratuita y no exclusiva para alojarla, almacenarla, mostrarla, adaptar su formato y distribuirla dentro del Servicio mientras esté publicada, y concedes a los demás usuarios una licencia para usarla, copiarla y modificarla para sus propias automatizaciones.",
      "Garantizas que tienes los derechos sobre lo que publicas y que cumple estos Términos. Podemos revisar, etiquetar, ocultar o retirar plantillas y suspender el derecho a publicar para mantener Atlas seguro, por ejemplo ante plantillas de alto riesgo, engañosas, infractoras o abusivas. Puedes denunciar contenido desde la app o en {email}. Las plantillas oficiales se ofrecen como ejemplos y pueden necesitar ajustes para tu configuración.",
    ),
    sync: sec(
      "9. Sincronización y disponibilidad",
      "La sincronización cifrada es opcional. Es gratis para uso personal; el uso no personal de la sincronización está cubierto por la licencia Business (Sección 10). Trabajamos para mantener el Servicio disponible, pero puede interrumpirse por mantenimiento, fallos o causas fuera de nuestro control. Como la sincronización es cifrada de extremo a extremo, no podemos recuperar datos si pierdes tus claves. Guarda exportaciones de los flujos importantes.",
    ),
    fees: sec(
      "10. Precio, licencia Business y reembolsos",
      "AutoFlow es gratis para uso personal, es decir, el uso por una persona para fines propios y no comerciales. Cualquier otro uso («uso no personal») —para una empresa, organización u organismo público, o con fines comerciales o de lucro, incluido el uso por empleados o contratistas para su trabajo— requiere una licencia Business de pago por cada cuenta de usuario a partir del 20 de octubre de 2026, 00:00 hora de Corea. Debes elegir el tipo de uso en la app y mantenerlo veraz y actualizado. Las funciones de la app siguen disponibles sin conexión elijas lo que elijas: la licencia Business se basa en la buena fe para funciones offline y se aplica técnicamente a la sincronización, donde las nuevas subidas de cuentas empresariales sin licencia válida se pausan.",
      "La licencia Business se vende como compra única de 1 o 12 meses. En la app en coreano se paga por PortOne (pago con tarjeta KCP en wones); en los demás idiomas, por PayPal (dólares estadounidenses). El precio, con impuestos incluidos, se muestra antes de pagar. No hay renovación automática y no guardamos tu tarjeta; una nueva compra amplía tu periodo actual. Cada compra incluye una clave de licencia como comprobante. Una clave emitida por nosotros puede activarse una vez, en una cuenta, y extiende la licencia Business de esa cuenta por su periodo.",
      "Desistimiento: según la Ley coreana de Protección del Consumidor en el Comercio Electrónico, puedes desistir de una compra en los 7 días siguientes al pago y recibir el reembolso íntegro. Como el plan Business es contenido digital que se presta desde el momento del pago, el derecho de desistimiento termina cuando empiezas a usarlo tras el pago (por ejemplo, al subir datos a la sincronización para uso empresarial), siempre que lo hayas aceptado al pagar; hasta entonces puedes desistir en cualquier momento. Si el servicio difiere de lo mostrado, anunciado o acordado, puedes desistir en los 3 meses siguientes a recibirlo o en los 30 días siguientes a cuando lo supiste o pudiste saberlo. Solicita los reembolsos en {email}; reembolsamos por el mismo medio de pago en un plazo de 3 días hábiles desde que confirmamos el desistimiento.",
      "Si no podemos prestar la sincronización por causas atribuibles a nosotros, o si dejamos de ofrecer la licencia Business, reembolsamos la parte no utilizada de tu periodo de forma proporcional. No pagar nunca bloquea tus datos: leer, exportar y borrar los datos sincronizados siempre es posible. Si cambiamos precios o añadimos nuevas funciones de pago, lo anunciaremos con antelación, no se aplicará a periodos ya pagados y el uso personal de la automatización local, Halt y la exportación seguirá siendo gratis.",
      "La sección 14 (sin compensación) también se aplica a los planes de pago, pero no limita los reembolsos descritos en esta sección ni tus derechos según la normativa de protección del consumidor.",
    ),
    ip: sec(
      "11. Nuestra propiedad intelectual",
      "El nombre, el logotipo, el software, las plantillas oficiales y el sitio de AutoFlow pertenecen a ProjectTeamForYou o a sus licenciantes y están protegidos por la ley. Estos Términos no te otorgan derechos sobre nuestras marcas. Si nos envías sugerencias, podemos usarlas sin obligación alguna hacia ti.",
    ),
    thirdParty: sec(
      "12. Servicios de terceros",
      "El Servicio interactúa con servicios que no controlamos, como tu sistema operativo, Google Play, GitHub, los proveedores de IA y las apps que automatizas. Su uso se rige por sus propios términos y políticas, y no somos responsables de ellos.",
    ),
    disclaimer: sec(
      "13. Exclusión de garantías",
      "En la máxima medida permitida por la ley, el Servicio se ofrece «tal cual» y «según disponibilidad», sin garantías de ningún tipo, expresas o implícitas, incluidas las de comerciabilidad, idoneidad para un fin concreto y no infracción. No garantizamos que los flujos se comporten igual en todos los dispositivos ni que el Servicio esté libre de errores. Nada de lo aquí dispuesto limita los derechos que te reconoce la normativa de consumo y que no pueden excluirse.",
    ),
    liability: sec(
      "14. Sin compensación y limitación de responsabilidad",
      "AutoFlow se proporciona de forma gratuita y \"tal cual\". En la máxima medida permitida por la ley, no ofrecemos compensación ni asumimos responsabilidad alguna por daños de ningún tipo —ya sean directos, indirectos, incidentales, especiales, consecuenciales o punitivos—, incluyendo, entre otros, la pérdida de beneficios, datos, cuentas o fondo de comercio, que surjan del uso del Servicio, de las automatizaciones que usted cree o ejecute, o de plantillas, resultados generados por inteligencia artificial o servicios de terceros. Usted utiliza las automatizaciones bajo su propio riesgo y debe revisarlas antes de ejecutarlas. Esta disposición no excluye la responsabilidad que no pueda ser excluida conforme a la legislación aplicable, como la responsabilidad por dolo o negligencia grave, o los derechos irrenunciables del consumidor.",
    ),
    indemnity: sec(
      "15. Indemnización",
      "En la medida en que lo permita la ley, aceptas compensarnos por las reclamaciones de terceros derivadas de tus flujos, tu contenido o tu incumplimiento de estos Términos.",
    ),
    termination: sec(
      "16. Terminación",
      "Puedes dejar de usar el Servicio cuando quieras y borrar tu cuenta en los ajustes de la app. Podemos suspender o cancelar el acceso si incumples estos Términos de forma grave o reiterada, si la ley lo exige o si dejamos de ofrecer el Servicio; en ese caso avisaremos con antelación razonable siempre que sea posible para que exportes tus datos. Las cláusulas que por su naturaleza deban subsistir seguirán vigentes.",
    ),
    changes: sec(
      "17. Cambios en estos Términos",
      "Podemos actualizar estos Términos. Publicaremos los cambios en esta página al menos 7 días antes de que entren en vigor, o al menos 30 días antes si te perjudican, y avisaremos de los cambios importantes a quienes tengan cuenta. Si sigues usando el Servicio después, los aceptas; si no estás de acuerdo, deja de usarlo.",
    ),
    law: sec(
      "18. Ley aplicable y litigios",
      "Estos Términos se rigen por las leyes de la República de Corea. Cualquier litigio derivado del Servicio se someterá al Tribunal de Distrito Central de Seúl como tribunal de primera instancia, sin perjuicio de las normas imperativas de protección de los consumidores y de los tribunales de tu país de residencia cuando la ley te reconozca ese derecho. Te animamos a escribirnos primero: la mayoría de los problemas se resuelven rápido.",
    ),
    misc: sec(
      "19. Disposiciones varias",
      "Si alguna cláusula resulta inaplicable, el resto sigue vigente. No exigir el cumplimiento de una cláusula no supone renunciar a ella. No puedes ceder tus derechos sin nuestro consentimiento; nosotros podemos cederlos en una reorganización o venta. Estos Términos están disponibles en 12 idiomas; si las versiones difieren, prevalece la inglesa salvo que la ley de tu país disponga otra cosa.",
    ),
    contact: sec("20. Contacto", "ProjectTeamForYou · {email}"),
  },
};
