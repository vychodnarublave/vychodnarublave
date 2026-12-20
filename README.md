# Východňar u Blave – web

Jednoduchá statická stránka s dashcam videami z Bratislavy.

- `index.html` – celá stránka (vzhľad aj skript)
- `data/videa.json` – zoznam videí (číslo, názov, popis, náhľad, odkaz)
- `data/odkazy.json` – sociálne siete (ľubovoľný zoznam) a odkaz na formulár
- `data/texty.json` – texty na webe (nadpis, úvod, sekcie, pätička)
- `img/` – logá a náhľady videí
- `.pages.yml` – nastavenie administrácie [Pages CMS](https://pagescms.org)

## Administrácia

1. Otvor https://app.pagescms.org a prihlás sa cez GitHub.
2. Povoľ aplikácii Pages CMS prístup k tomuto repozitáru.
3. Vyber repozitár. V ľavom menu uvidíš **Videá**, **Sociálne siete a formulár** a **Texty na webe**.
4. Nové video: pridaj položku, nahraj náhľad, vlož odkaz na YouTube Shorts alebo TikTok a ulož. Stránka sa sama aktualizuje.

## Zverejnenie (Cloudflare Pages, zadarmo)

Cloudflare Pages → Create → Pages → Connect to Git → vyber tento repozitár.
Framework preset: **None**, build command nechaj prázdny, output directory: `/`.
Každá zmena v repozitári (aj z administrácie) sa na webe objaví do minúty.

Lokálny náhľad: `python3 -m http.server` v tomto priečinku a otvor http://localhost:8000.
