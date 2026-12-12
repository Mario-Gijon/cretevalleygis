# DEMO.02.UX.AREAS

## Refinamiento de Áreas

- La selección para comparar u operar se realiza con checkboxes junto a cada geometría de la lista.
- Las acciones aparecen solo cuando existe selección; la comparación se ofrece al seleccionar al menos dos superficies y las operaciones siguen disponibles para las selecciones válidas de una sola geometría.
- El estado de guardado y la acción «Guardar» ocupan menos espacio. La persistencia y sus estados no cambian.
- La previsualización de operaciones destaca las geometrías de entrada en azul y el resultado en verde lima, con una leyenda común. «Centrar resultado» encuadra ambas capas. El paso final mantiene visible el mapa y deja los datos técnicos plegados.
- El comparador exploratorio conserva la matriz y el filtro de categorías existentes. La edición permite marcar áreas y criterios de forma directa, en orden natural y canónico.

## Criterios solares en el comparador

La categoría Solar no se incorpora en este refinamiento. El catálogo del comparador GIS contiene criterios canónicos de geometría, elevación, pendientes y orientación, mientras que los resultados solares se identifican por producto e incluyen fuente, plano, período, unidad, versión de dataset, algoritmo, cobertura y estado de calidad. La vista independiente del comparador recibe análisis topográficos, no resultados solares; por ello no puede comprobar actualmente que todas las áreas tengan análisis solares vigentes y comparables para la misma selección.

Para incorporarlos sin mezclar valores incompatibles, primero hace falta definir una medida y unidad comunes, exigir un producto y período compatibles, comprobar que cada resultado corresponde a la revisión geométrica vigente y decidir cómo presentar cobertura parcial y ausencia de datos. También debe exponerse al comparador un contrato que incluya esos resultados y su procedencia. Hasta entonces, mostrar una categoría Solar podría comparar silenciosamente productos o períodos distintos, o confundir un análisis ausente con un valor comparable.
