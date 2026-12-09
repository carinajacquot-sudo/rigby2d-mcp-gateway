# LIVRAISON — Passerelle MCP distante Rigby2D

**Statut : déployée, testée en production, opérationnelle.**

---

## 1. Ce qui est livré

| | |
|---|---|
| **Dépôt GitHub** | https://github.com/carinajacquot-sudo/rigby2d-mcp-gateway (public) |
| **URL MCP distante** | `https://rigby2d-mcp-gateway.onrender.com/mcp` |
| **Santé** | https://rigby2d-mcp-gateway.onrender.com/health |
| **Jeton d'accès** | `rgby_VJHUZmN0aKGAO_UOp675Lrdygt3PIWTD` (stocké dans `.render-token`, git-ignoré ; aussi dans les env vars Render sous `AUTH_TOKENS`) |
| **Service Render** | `srv-dccdtfc9v7es73cg1u70` · plan Free · Node 20.20.2 · région Frankfurt · health check `/health` |
| **Outils** | **61/61** outils officiels Rigby2D 0.6.2, inchangés |

## 2. Architecture réellement construite

```
Agent IA (Claude) ──HTTPS──► passerelle Render (Node)
                              ├─ Streamable HTTP  /mcp   (sessions, SSE, erreurs JSON-RPC)
                              ├─ projet store     /var/data/projects/<projet>/
                              ├─ upload/download  /files/upload, /files/download
                              └─ stdio ──► 1 process Rigby2D MCP par projet (racine = ce dossier)
                                              └─ outils officiels ──► .rigby, images, .json, .skel
```

Points d'implémentation qui ont demandé une étude du code source officiel :

- `src/mcp/protocol.js` n'implémente **que le stdio** (JSON-RPC ligne par ligne), révisions `2025-06-18`, `2025-03-26`, `2024-11-05`, sans sessions ni auth. La passerelle fournit donc le transport HTTP, les `Mcp-Session-Id`, le SSE, les codes 202/404/406 et relaie les erreurs JSON-RPC telles quelles.
- `Workspace.open(roots)` du dépôt officiel confine déjà chaque chemin par `realpath` : la passerelle s'appuie dessus en lançant **un process enfant par projet**, avec ce dossier comme unique racine — pas de réimplémentation du sandbox, et un projet ne peut pas atteindre un autre.
- Le serveur lit sa version dans `../package.json` : le runtime est donc copié dans `DATA_DIR/cache/runtime` (avec `package.json` et un lien `node_modules`), jamais dans le dossier projet — un upload ne peut pas écraser le code du serveur.
- Les `.rigby` sont des ZIP (`project.json` + `images/`) : l'upload passe par le lecteur/écrivain ZIP officiel (`src/editor/zip.js`), donc l'archive produite reste un fichier `.rigby` valide.

## 3. Ce qui a été testé — pour de vrai

**En production (`https://rigby2d-mcp-gateway.onrender.com`), 14/14 :**

| Test | Résultat |
|---|---|
| `GET /health` | `ok` · Rigby2D 0.6.2 · mémoire vue : 512 Mo |
| Requête sans jeton | `401` |
| `initialize` | `2025-06-18` + `Mcp-Session-Id` |
| `tools/list` | **61 outils** |
| `notifications/initialized` | `202` |
| Session inconnue | `404` (le client ré-initialise) |
| Méthode inconnue | `-32601` |
| Upload `.rigby` (2,3 Mo, 74 entrées) | 39 os, 3 animations |
| `inspect_project` | NILA · 39 os · 42 slots |
| `describe_rig` | 39 os |
| `validate_project` | `valid: true` |
| `add_bone` | écrit dans le projet |
| Relecture après écriture | os présent (même dossier projet) |
| `GET /archive` | `.rigby` 2,3 Mo téléchargé |

**Outils lourds, même service, sans redémarrage :**

- `export_sprite_sheet` (wave, fps 8, scale 0.5) → 7 feuilles PNG + JSON, PNG **1390×1271 valide**, récupéré par `/raw/` (253 Ko).
- `convert_project` → JSON squelette 4.3 (556 Ko).
- `run_script` (Pyodide) → `{"dryRun":true,"output":["py ok"]}`.
- `lint_animations`, `set_workspace`, `set_output` → réponses attendues.
- Après ces appels : service toujours `ok`, 1 process enfant, 104 Mo utilisés sur 512.

**Sécurité testée :** `inspect_project {"path":"../../etc/passwd"}` → *File not found* ; `GET /api/projects/<p>/raw/../../tokens.json` → `404` ; `POST /api/projects/..%2f..%2ftmp/...` → `400` ; jeton jamais renvoyé par l'API (seulement son empreinte SHA-256 tronquée dans `/api/status`).

## 4. Configuration Claude (prête à coller)

**Claude Code :**

```bash
claude mcp add --transport http rigby2d https://rigby2d-mcp-gateway.onrender.com/mcp \
  --header "Authorization: Bearer rgby_VJHUZmN0aKGAO_UOp675Lrdygt3PIWTD" \
  --header "Mcp-Param: project=demo-hero"

claude mcp list        # rigby2d … connected
```

**Client MCP avec transport HTTP (Claude Desktop récent, Cline, Zed, Continue…) :**

```json
{
  "mcpServers": {
    "rigby2d": {
      "type": "http",
      "url": "https://rigby2d-mcp-gateway.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer rgby_VJHUZmN0aKGAO_UOp675Lrdygt3PIWTD",
        "Mcp-Param": "project=demo-hero"
      }
    }
  }
}
```

**Client uniquement stdio (Claude Desktop ancien) — via `mcp-remote` :**

```json
{
  "mcpServers": {
    "rigby2d": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://rigby2d-mcp-gateway.onrender.com/mcp",
               "--header", "Authorization: Bearer rgby_VJHUZmN0aKGAO_UOp675Lrdygt3PIWTD",
               "--header", "Mcp-Param: project=demo-hero"]
    }
  }
}
```

**Phrases de test une fois connecté :** « liste les outils rigby2d » (61), « inspecte project.rigby et dis-moi quelles images manquent », « ajoute un os queue à la racine et une animation de 1 s qui le fait onduler ».

## 5. Boucle éditeur ↔ serveur (le point critique)

La passerelle **ne peut pas piloter l'onglet rigby2d.com** : l'éditeur web n'expose aucune API de contrôle distant (vérifié dans le code de `src/editor/aiconnect.js` : l'intégration officielle est un `.mcpb` local, pas un serveur). La synchronisation est donc explicite, avec trois modes :

| Sens | Moyen |
|---|---|
| Éditeur → serveur | Dans l'éditeur *File ▸ Save* le `.rigby`, puis https://rigby2d-mcp-gateway.onrender.com/files/upload (page navigateur, jeton + nom de projet). Mode `replace` = le fichier remplace le projet ; mode `images` = on garde le `project.json` **modifié par l'agent** et on ne récupère que les nouveaux dessins. |
| Agent → projet | Les outils écrivent dans le dossier projet du serveur. |
| Serveur → éditeur | https://rigby2d-mcp-gateway.onrender.com/files/download renvoie un `.rigby` à ouvrir sur rigby2d.com/editor/. |
| Automatisé | `node scripts/sync.mjs push|pull|watch <url> <token> <projet> <dossier>` |

API brute si tu préfères scripter : `POST /api/projects/<p>/workfile`, `GET /api/projects/<p>/archive`, `GET /api/projects/<p>/raw/<fichier>`, `GET /api/tools`, `GET /api/status`.

## 6. Limites — clairement identifiées

1. **Render Free s'endort** après ~15 min sans trafic : premier appel ensuite = 30–60 s de réveil. Les clients réessaient ; la passerelle répond `404 Session not found: re-initialize` pour qu'ils ré-initialisent proprement. Aucun script de ping n'est un garantie de disponibilité — il ne maintient le service éveillé que tant qu'il tourne, et Render peut de toute façon recycler l'instance.
2. **Disque éphémère** (choix « 100 % gratuit ») : les projets survivent à une mise en veille/réveil, **pas** à un redéploiement. Le dépôt garde le code ; le `.rigby` maître reste chez toi (ou dans un dossier synchronisé) et se re-pousse en mode `images`. Un disque Render monté sur `/var/data` (payant, ~0,25 $/Go/mois) rendrait les projets durables — l'app le détecte automatiquement.
3. **Mémoire 512 Mo** : garde-fous ajoutés (headroom cgroup, outils lourds sérialisés, heap enfant plafonné à 384 Mo, `MAX_SERVERS=2`, `MAX_UPLOAD_MB=80`). Un rendu démesuré (feuille pleine résolution d'un personnage de 2,3 Mo) échoue maintenant **proprement** avec un message actionnable au lieu de tuer l'instance ; `fps`, `scale`, `max_width` et le sous-ensemble d'animations permettent de le faire tenir.
4. **`run_script`** dépend de Pyodide (~64 Mo au premier appel, ~170 Mo de RAM) : inclus dans les dépendances, fonctionne, mais c'est l'appel le plus coûteux sur le plan gratuit.
5. **PSD / `autorig` depuis un PSD** : `ag-psd` non installé (il lui faut aussi un canvas). AutoRig depuis un `.rigby` en calques fonctionne sans rien installer.
6. **Rendu vidéo** : c'est une fonction de l'éditeur (*File ▸ Render animation*), pas un outil MCP. La passerelle prépare scène, caméra, réglages film et spritesheets — pas l'encodage d'un film.

## 7. Opérations

```bash
# redéployer (depuis le dépôt)
RENDER_API_KEY=rnd_... node scripts/deploy-render.mjs    # idempotent, lance le smoke test à la fin
# tester le service en ligne
TOKEN=$(cat .render-token) node test/smoke.mjs https://rigby2d-mcp-gateway.onrender.com $TOKEN essai test/fixture-nila.rigby
# mettre à jour Rigby2D embarqué (actuellement 0.6.2)
node scripts/vendor.mjs main
```

Variables d'environnement : `AUTH_TOKENS`, `PUBLIC_BASE_URL`, `PROJECTS_DIR`, `DATA_DIR`, `MAX_UPLOAD_MB`, `MAX_SERVERS`, `NODE_MAX_OLD_SPACE_MB`, `SPAWN_HEADROOM_MB`, `HEAVY_HEADROOM_MB`, `TOKEN_TTL_DAYS`.

## 8. n8n

Le service **n8n (`srv-d5bmtt7gi27c738vqaq0`) n'a été ni lu en détail, ni modifié, ni redémarré, ni utilisé**. Les scripts ne ciblent que le service `rigby2d-mcp-gateway` (résolu par son nom) et l'API n'a servi qu'à créer/configurer/déployer ce service.
