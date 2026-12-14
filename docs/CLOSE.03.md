# CLOSE.03 — Revisión visual GIS–DSS

## Cambios

- Las cuatro filas solares del paso de criterios presentan etiquetas cortas: «Irradiación ERA5 horizontal», «Irradiación ERA5 óptima», «Irradiación SARAH3 horizontal» e «Irradiación SARAH3 óptima».
- Las modificaciones locales de `CartographicLayerPanel.tsx` separan retirar una capa de desactivarla con su interruptor; la misma interacción se aplica al panel compartido del visor aislado.
- `DrawingToolbar.tsx` explica la acción del modo Explorar mediante una instrucción breve.
- Los cambios de etiquetas son únicamente de presentación; no alteran criterios, cálculos, cobertura ni identificadores científicos.

## Validación

- Typecheck GIS: aprobado.
- `git diff --check`: aprobado.
- Revisión visual del panel de capas en tema claro y restauración del tema previo: correcto.
- La interacción local de retirada/desactivación se había comprobado en el mapa principal y el visor 3D aislado; en esta revisión no se cambió ninguna preferencia ni dato de proyecto.
- La matriz histórica y el panel de consulta de Issues muestran valores y detalles; el visor asociado distingue explícitamente la visualización topográfica actual de los datos históricos.
- La pestaña de prueba no permitió confirmar el viewport real de 390 × 844. La comprobación móvil queda pendiente.

## Limitaciones

No se pudo completar una revisión visual de los seis pasos con alternativas manuales y GIS en un borrador sintético independiente. El único borrador disponible en el asistente estaba guardado y no tenía accesibles sus pasos posteriores; se conservó sin cambios. No se repitieron las validaciones funcionales aprobadas en CLOSE.02.1.
