#!/bin/sh
# Unisce le tre parti nella pagina dell'app (quella caricata come artifact su claude.ai).
cd "$(dirname "$0")" && cat part1.html tpl.html part2.html > topcolor-inserzioni.html && echo "Creato app/topcolor-inserzioni.html"
