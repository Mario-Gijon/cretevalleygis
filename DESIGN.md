# Decisiones visuales

- La interfaz en español mantiene un panel plegable, compacto y redimensionable que prioriza el mapa. El panel tiene dos pestañas: **Capas** y **Áreas**.
- **Áreas** abre primero la lista. Al elegir un elemento o seleccionarlo en el mapa, la misma pestaña muestra sus propiedades y medidas; un botón visible permite volver a la lista.
- La ficha de cada polígono ofrece un análisis del terreno bajo demanda. Los indicadores principales se muestran primero; distribuciones y metadatos quedan en secciones plegables, con advertencias de cobertura visibles y sin interferir con la navegación del mapa.
- Los análisis pertenecen al área y a la revisión de su geometría. Renombrar conserva el resultado; editar invalida solo ese resultado y eliminar el área retira solo su estado asociado.
- Con al menos dos áreas (simples o compuestas), **Comparar áreas** abre una matriz amplia independiente del panel. Un área compuesta conserva una sola identidad y columna; sus criterios se agrupan por tema, muestran el estado y la cobertura de cada análisis, y distinguen explícitamente valores pendientes o insuficientes de un cero.
- El botón **Calcular criterios** inicia bajo demanda solo los análisis topográficos pendientes de la selección. La matriz muestra el área y fase actuales, el trabajo reutilizable y el progreso por áreas; los criterios geométricos se calculan sin procesamiento de terreno. La selección queda fija durante el lote y detenerlo conserva el resultado del trabajo activo antes de permitir continuar.
- Los elementos dibujados conservan un estilo común y transparente. La ficha se limita a propiedades, medidas y acciones disponibles; no ofrece preparación manual de datos topográficos.
- La pestaña **Capas** conserva cinco mapas base convencionales y agrupa tres vistas topográficas seleccionables directamente: Elevación, Pendientes y Orientación de laderas. Todas reutilizan una fuente de terreno WebGL; los ajustes y leyenda solo aparecen en esas vistas.
- El relieve sombreado se activa por separado. Opacidad, intensidad y leyenda se agrupan en ajustes plegados para mantener despejado el panel; elevación ofrece escalas absoluta y adaptativa, con la absoluta como predeterminada.
- Pendientes y orientación usan clases y colores fijos desde el zoom mínimo del mapa. En vistas alejadas, un estado discreto indica que la representación está generalizada según la resolución de los datos.
- Inter, iconografía Lucide y superficies neutras con bordes discretos mantienen la identidad definida en los tokens CSS. El lima se reserva para acentos puntuales.
- El modo claro y oscuro conserva el mismo contraste. En pantallas pequeñas, el panel se superpone al mapa y reduce el espacio que ocupa.
- Las herramientas forman una barra flotante compacta; los estados activos y las instrucciones tienen que ser claros sin cubrir la cartografía.
- El selector 2D/3D mantiene ambos modos dentro del mismo espacio de trabajo. En 3D se conserva el estilo de la aplicación, se reducen los controles a navegación y perspectiva, y se ocultan temporalmente las herramientas exclusivas de OpenLayers.
- Las geometrías comparten un solo estado de sesión en OpenLayers y se representan en 3D con capas vectoriales nativas sobre el terreno. El estilo turquesa con contorno azul se conserva; la selección gana un acento lima. Clic selecciona sin desplazar la cámara y la acción de localizar desde la lista encuadra la geometría completa manteniendo la perspectiva. En solapes se priorizan punto, línea y superficie; entre superficies se elige la creada más recientemente.
- Buffers, perfiles y operaciones que dependen de una vista previa del mapa siguen disponibles en 2D; el visor 3D los señala y evita dejar una confirmación oculta. La exageración y las elevaciones de Mapzen son visuales y no alteran medidas ni resultados analíticos.
- Al cambiar de modo se toma centro y escala del visor activo; el 3D guarda aparte su rumbo e inclinación. El retorno a Creta restablece posición, zoom y perspectiva juntos.
- El visor 3D usa controles compactos para estilo vectorial y exageración. La exageración se explica como visual y no analítica; orientación, escala y atribuciones permanecen visibles sin competir con el mapa.
- **Inspeccionar** se activa como herramienta independiente junto a la barra. Su ficha muestra una sola consulta temporal, permite copiar coordenadas y distingue carga, ausencia de datos y error; al salir limpia el marcador. Los valores son orientativos y no se mezclan con las áreas ni con los análisis zonales.
- El perfil de elevación de una línea se presenta en un panel compacto sobre el borde inferior del mapa. La gráfica sincroniza la muestra señalada con un marcador temporal en el mapa; cerrar el panel conserva el resultado en memoria y editar la geometría lo invalida.
- La acción **Crear zona de influencia** aparece en la ficha de puntos, líneas y áreas. Distancia, unidad y nombre se agrupan en un control compacto; el contorno ámbar discontinuo indica una vista previa calculada en el backend, que se incorpora solo tras confirmarla. Cancelar retira la vista previa y conserva el elemento original.
- Con dos o más áreas, la lista ofrece **Operaciones geométricas**. El panel en línea permite elegir unión, intersección o diferencia sin bloquear el mapa; la superficie discontinua es una vista previa del backend. Solo confirmar añade una nueva área, y editar o eliminar cualquiera de las fuentes invalida esa vista previa.
- Las áreas compuestas se presentan como una sola área con una indicación discreta del número de polígonos. Superficie, perímetro y análisis consideran sus componentes y huecos; la ficha no añade controles específicos para `MultiPolygon`.
- El buscador compacto vive en la cabecera. Ofrece sugerencias locales de Natural Earth o una opción inmediata para coordenadas decimales; flechas y Enter permiten elegir sin depender del ratón. Seleccionar una ubicación solo navega el mapa y usa un marcador temporal, sin cambiar capas, dibujos ni análisis.
- La atribución cartográfica permanece junto al mapa. No se duplica en el panel.
- La escala gráfica, las coordenadas y las mediciones permanecen compactas en los bordes del mapa, también en pantallas pequeñas.
- Las teselas de relieve sirven solo como contexto visual. Los datos preparados por área se conservan para análisis posteriores y no se activan al dibujar o seleccionar geometrías.
- La vista 3D aislada de un área consume una cuadrícula de elevación versionada derivada del DEM numérico Copernicus enlazado a un análisis completado. El contrato mantiene la geometría local en metros, identifica las posiciones de muestra y representa NoData como nulo; no sustituye los resultados zonales ni consulta imágenes de mapa como fuente de altura.
- El modelo 3D aislado mantiene controles separados para forma, tema, límite, malla y exageración. Sus cinco temas son Relieve natural, Elevación absoluta, Relieve sombreado, Pendientes y Orientación. Las dos variables discretas usan la clasificación y paleta fijas del GIS sobre una textura de muestras con filtrado nearest, UV de centro de texel y sin mipmaps; no reutilizan interpolación de color por vértice. La orientación se refiere al norte de cuadrícula y separa norte válido, terreno plano y NoData. Las categorías son una visualización de la cuadrícula muestreada, no estadísticas zonales ni valoración de idoneidad. Una variable NoData se pinta neutralmente sobre elevación existente; NoData de elevación conserva huecos sin triángulos. Los límites son un overlay independiente con relleno, contorno u ocultos; la malla muestra aristas únicas válidas. Cambiar tema reutiliza renderer y geometría, mantiene cámara y exageración, y no recalcula ni solicita datos.
- Al abrir, el endpoint del modelo aislado solicita contrato 1.1 con elevación y derivados alineados; solo ante códigos explícitos de incompatibilidad o ausencia de derivados se recupera el modelo 1.0 y se deshabilitan Pendientes y Orientación con una explicación y acción de reintento. Errores generales no activan fallback silencioso. La cobertura temática distingue muestras válidas en la cuadrícula del solapamiento `fraction_of_elevation_samples_covered` con elevación; ambas son orientativas y no sustituyen resultados zonales ni criterios objetivos del DSS.
- Las curvas de nivel del visor aislado son una superposición opcional derivada de los triángulos válidos y las cotas absolutas de la cuadrícula visual. La interfaz mantiene independientes su visibilidad, intervalo, énfasis de cotas maestras y opacidad; NoData queda abierto y la exageración transforma las curvas junto al modelo, sin alterar sus alturas clasificadas. Se explica que el intervalo automático es efectivo/visible y que la cuadrícula generaliza el DEM; las curvas no se presentan como topografía de precisión. La vista superior coloca el norte de cuadrícula arriba, mientras órbita y restablecimiento de perspectiva siguen disponibles.
- PostgreSQL/PostGIS es un servicio local aislado en una red Docker interna y con volumen persistente propio. El esquema versionado `gis` contiene `projects` y `geometries`, unidos por `project_id` obligatorio con eliminación restrictiva. Ambas tablas usan UUID y timestamps del servidor; `geometries.geometry` es 2D EPSG:4326 con restricciones PostGIS, un GiST espacial y revisión EWKB administrada por trigger. Alembic 1.20.1 corre como servicio administrativo puntual; FastAPI no migra al arrancar y usa solo el rol de aplicación, que carece de DDL y escritura del historial de migraciones. La API REST persiste y recupera proyectos y geometrías, limita GeoJSON, pagina listados y protege la edición/eliminación con ETags y `If-Match`.
- En la pestaña **Áreas**, el selector **Proyecto** separa la exploración temporal de los proyectos persistentes. Las geometrías recuperadas conservan su ID local OpenLayers durante su sesión y guardan por separado el UUID, revisión PostGIS y token ETag. Cargar un proyecto es una operación de solo lectura, completa y paginada; un error no deja una hidratación parcial. Guardar requiere una acción explícita. El nombre y la geometría se parchean solo cuando cambian y la revisión local nunca se confunde con `geometry_revision`.
- Los estados de persistencia son etiquetas textuales discretas junto a cada elemento. El conflicto `412` permite escoger la versión remota o volver a aplicar explícitamente los cambios locales. Una respuesta perdida o inválida tras `POST` se consulta antes de ofrecer un reenvío; los candidatos requieren asociación manual uno a uno y cualquier nuevo envío advierte del riesgo de duplicado. No existe garantía exactamente una vez. Actualizar el catálogo no reemplaza el mapa; abrir un proyecto fallido y recargar el proyecto activo son acciones separadas. Las eliminaciones esperan confirmación del servidor antes de retirar la geometría del mapa. La interfaz no guarda análisis, perfiles, criterios, comparaciones ni preferencias de vista por proyecto; aún no existe autenticación ni autorización por proyecto.

# Arquitectura objetivo GIS–DSS (planificada, no implementada)

El **DSS será la aplicación principal de toma de decisiones**. El GIS seguirá siendo un servicio técnicamente independiente que aporta cartografía, geometrías, datos objetivos y visores. Esta sección describe el destino acordado; no afirma que esos flujos, contratos, permisos o publicaciones existan hoy.

## Cuatro contextos de uso previstos

1. **GIS independiente:** exploración, creación de geometrías y análisis geográfico desde el propio GIS.
2. **Creación desde el DSS:** quien crea un problema abrirá el GIS mediante **Crear alternativas geográficas**, definirá las alternativas, elegirá los criterios objetivos que se transferirán y volverá al DSS para continuar configurando el problema.
3. **Evaluación desde el DSS:** un único botón **Ver alternativas en GIS** abrirá conjuntamente todas las alternativas vinculadas al problema para inspeccionarlas y compararlas, incluidos sus modelos 3D.
4. **Finished Issue:** el mismo acceso conjunto abrirá las versiones históricas utilizadas en la decisión finalizada.

## Responsabilidades e invariantes futuros

- El vínculo entre un problema DSS y su proyecto GIS será permanente. Cada alternativa tendrá un identificador estable que permita abrirla y relacionar sus resultados sin depender del nombre o del orden de la lista.
- El GIS transferirá criterios objetivos con unidades, valores, cobertura y procedencia. El DSS conservará la responsabilidad sobre preferencias, criterios subjetivos, pesos, algoritmos de decisión y rankings.
- El DSS podrá recibir imágenes representativas de alternativas. Los accesos y retornos serán bidireccionales y conservarán problema, fase y selección de alternativas.
- La autenticación será compartida y los permisos dependerán del rol y la fase del problema. Las alternativas publicadas para inspección serán de solo lectura.
- Las publicaciones serán inmutables e incluirán geometrías, criterios y resultados utilizados. Se conservará evidencia suficiente para reproducir análisis y modelos históricos; las capas históricas preservadas se distinguirán de fuentes externas que puedan cambiar.
- La inspección conjunta facilitará comparar alternativas y, posteriormente, comparar sus modelos 3D a la vez.
- La comunicación cruzada utilizará APIs y contratos versionados. El DSS no accederá directamente a las tablas internas de GIS.
- Todavía no se fijan rutas, esquemas de identidad, formatos de token, modelos de permisos ni contratos finales. Se decidirán tras inspeccionar la implementación real de `CreteValleyDSS`.

## Plan de trabajo previsto

| Hito | Alcance |
| --- | --- |
| 03B.3B.1 | Consolidar la persistencia geográfica y proteger sus operaciones concurrentes. |
| 03B.4 | Crear el gestor de proyectos GIS. |
| 03B.5A | Persistir análisis geográficos. |
| 03B.5B | Persistir criterios objetivos. |
| 03B.5C | Publicaciones y versiones inmutables de alternativas. |
| 03C.1 | Estudiar la arquitectura real del DSS. |
| 03C.2 | Definir el contrato GIS–DSS versionado. |
| 03C.3 | Diseñar e implementar autenticación y contexto compartido. |
| 03C.4 | Construir la primera integración funcional bidireccional. |

Después continuarán las capas geográficas, los análisis espaciales avanzados, la interoperabilidad y la integración completa. Se prioriza validar el acoplamiento con el DSS antes de completar todas las funcionalidades GIS; ningún hito posterior de esta lista forma parte de la aplicación actual.
