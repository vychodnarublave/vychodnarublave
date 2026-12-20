# Východňar u Blave – web

Jednoduchá statická stránka s dashcam videami z Bratislavy.

- `index.html` – celá stránka (vzhľad aj skript)
- `data/videa.json` – zoznam videí (číslo, názov, popis, náhľad, odkaz)
- `data/odkazy.json` – sociálne siete (ľubovoľný zoznam) a odkaz na formulár
- `data/texty.json` – texty na webe (nadpis, úvod, sekcie, pätička)
- `img/` – logá a náhľady videí
- `posli.html` – formulár na posielanie videí (nahráva do Cloudflare Workera)
- `worker/worker.js` – Cloudflare Worker + R2, ktorý videá prijíma (prehľad prijatých videí na `/admin?t=HESLO`)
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

## Formulár na posielanie videí (Cloudflare Worker + R2)

1. Cloudflare → **R2** → vytvor bucket, napr. `dashcam-videa`.
2. **Workers & Pages → Create → Worker**, vlož obsah `worker/worker.js` a klikni Deploy.
3. Vo Workeri: **Settings → Bindings → R2 bucket**, názov `VIDEA`, vyber bucket.
4. **Settings → Variables and Secrets**: pridaj Secret `ADMIN_TOKEN` (tvoje heslo). Nepovinne `DISCORD_WEBHOOK` pre upozornenia.
5. Adresu Workera (napr. `https://dashcam.xxx.workers.dev`) vlož v admine do **Sociálne siete a formulár → Adresa Cloudflare Workera**.
6. Prijaté videá: `https://ADRESA-WORKERA/admin?t=TVOJE_HESLO`.

Ak web pobeží na inej adrese ako vychodnarublave.github.io, pridaj vo Workeri premennú `ALLOWED_ORIGINS` s adresou webu.
