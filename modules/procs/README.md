# Module `procs` — Procédures UVCDR

API de l'application **Procédures UVCDR** (code `PROCS`, front
`UNIS/procedures`, URL `[DOMAIN]/procedures`) : centralisation des
procédures / modes opératoires (documents Word et PDF), classement par
catégories, recherche plein texte (y compris dans le texte des documents),
versions et traçabilité.

## Installation

1. Jouer `sql/PROCS.tables.sql` (crée la base `PROCS`, ses tables, quelques
   catégories de départ et déclare l'application `PROCS` dans
   `USERSMANAGER.dbo.APPLICATIONS`). Script idempotent.
   Puis `sql/PROCS.applications.sql` (affiliation aux applications UNIS et
   catégories système), aussi à jouer sur une base existante **avant** de
   déployer l'API. Script idempotent.
   Puis `sql/PROCS.drafts.sql` (brouillons de version), dans les mêmes
   conditions : **avant** de déployer l'API.
2. Variables d'env (`config/env/*.env`) : `DB_APP_CODE_PROCS="PROCS"`,
   `DB_NAME_PROCS="PROCS"`. Optionnelles (`.env`) : `PROCS_EDITOR_PERMS`,
   `PROCS_MAX_FILE_MB`, `PROCS_PREVIEW`, `PROCS_SOFFICE_TIMEOUT_MS`,
   `PROCS_LINK_TTL_DAYS`,
   `SOFFICE_PATH` (cf. `.env.example`).
3. Dans users-manager, donner une permission sur l'application `PROCS` :
   - `DEV`, `SUPERADMIN`, `ADMIN` (= `MODIFY_PERMS`, ou `PROCS_EDITOR_PERMS`)
     → **rédacteurs** : ajout, modification, versions, publication,
     archivage, suppression, catégories, traçabilité ;
   - toute autre permission → **lecteurs** : recherche et lecture des
     procédures publiées, accusé de lecture. Une procédure rangée dans
     une catégorie désactivée (elle-même ou un de ses parents) leur est
     masquée ; les rédacteurs la voient (`CAT.ACTIVE = false`,
     `CAT.INACTIVENAME`). De même pour une procédure réservée aux
     utilisateurs d'une application UNIS sur laquelle ils n'ont aucun droit
     (voir « Applications UNIS »).
4. (Recommandé) LibreOffice sur le serveur : aperçu PDF des documents Word
   dans le navigateur et extraction du texte des `.doc` / `.rtf`. Sans
   LibreOffice, les `.docx` / `.odt` / `.pdf` restent indexés ; les Word
   sont alors proposés en téléchargement + affichage du texte extrait.
5. (Recommandé) Tesseract OCR sur le serveur, avec la langue française :
   lecture du texte des PDF scannés. Variables `TESSERACT_PATH` et
   `PROCS_OCR*` : cf. `.env.example`. Après l'installation, relancer
   l'extraction des documents déjà déposés (filtre « Non indexées » du front).

Le jeton doit avoir été émis **pour l'application PROCS** : un ADMIN d'une
autre application UNIS n'est pas rédacteur ici (460 sinon).

## Modèle

| Table | Rôle |
|---|---|
| `PROCCATEGORIES` | catégories (3 niveaux max, ex. Informatique › Réseau › Serveur EXT), couleur, icône, ordre, active |
| `PROCEDURES` | fiche : référence (unique, générée — voir ci-dessous), titre, résumé, catégorie, responsable, statut `DRAFT`/`PUBLISHED`/`ARCHIVED`, version courante, prochaine révision, suppression logique |
| `PROCKEYWORDS` | mots-clés |
| `PROCVERSIONS` | versions du document : n°, motif, fichier (`FILECODE` → `APPATTACHMENTS.ATTACHMENTS`), aperçu PDF (`PREVIEWCODE`), SHA-256, **texte extrait** (`CONTENTTEXT`) et état de l'extraction (`TEXTSTATUS`) |
| `PROCHISTORY` | journal : action, détail JSON (avant/après champ par champ, fichier, empreinte, motif), auteur, dev en simulation (`DEVEMAIL`), date |
| `PROCCONSULTS` | consultations (`VIEW`) et téléchargements (`DOWNLOAD`), dédoublonnés sur 10 min |
| `PROCACKS` | accusés de lecture (« J'ai lu et compris ») par version |

Fichiers : `UPLOAD_PATH/PROCS/AAAA/MM/JJ/…` via `StorageService`, table
`ATTACHMENTS` (`APPCODE='PROCS'`, `ENTITYTYPE` `PROCVER` = document,
`PROCPRV` = aperçu PDF, `ENTITYID` = `VERID`). Le document est servi par
`GET /versions/:verid/file` (authentifié, consultation tracée) — le front
n'utilise pas l'URL statique `/api/uploads`.

## Applications UNIS

Une fiche peut être affiliée à une application (`PROCEDURES.APPID` →
`USERSMANAGER.dbo.APPLICATIONS`). `APPRESTRICT = 1` (défaut quand une
application est ajoutée) la réserve aux lecteurs qui ont un droit sur cette
application, direct ou par groupe (`V_UserPermissions`, `PRMLVL > 0`,
application active) ; `0` : simple information, visible de tous. La règle
s'applique partout (liste, recherche, compteurs, fichier, texte, accusé de
lecture, assistant). Les rédacteurs voient toutes les fiches. En simulation,
ce sont les droits du compte simulé qui comptent.

La catégorie (`CATID`) est obligatoire sans application, facultative avec :
une fiche sans l'une ni l'autre est refusée (400, `utils.assertClassified`).

Catégories système (`PROCCATEGORIES.SYSCODE`) : `APPROOT` = « Applications
UNIS », `APP` = une par application active (hors services, `HOME` et `BAS`).
Créées et renommées par `services.syncAppCategories` (à la lecture des
catégories, une fois par minute au plus). Ni supprimables, ni renommables, ni
déplaçables (409) ; description, couleur, icône et activation restent libres.
Leur icône est le logo de l'application dans users-manager (`APPLOGO` =
`APPLICATIONS.LOGLNK` : icône Font Awesome ou URL d'image), sauf si une autre
icône que celle d'origine (`cube`) est choisie dans les paramètres.
On ajoute des sous-catégories dans une application, pas directement dans
« Applications UNIS ». La catégorie d'une application montre aussi les fiches
qui lui sont affiliées mais rangées ailleurs (`LINKEDCOUNT`, en plus de
`PROCCOUNT`). Les fiches sans catégorie (application seule) sont comptées dans
`UNFILEDCOUNT`, identique sur chaque ligne : le total de toutes les procédures
est la somme des `PROCCOUNT` plus `UNFILEDCOUNT`. Les lecteurs ne reçoivent que celles où ils ont une
procédure à lire.

## Brouillons de version

`POST /procedures/:prcid/versions` avec `DRAFT=true` dépose une version sans
la mettre en vigueur (`PROCVERSIONS.STATE = DRAFT`). Elle n'existe pas pour les
lecteurs : ni liste, ni compteur, ni fichier, ni lien direct, ni recherche.

- `PUT /versions/:verid/validate` : la version passe en vigueur (`VALID`).
  Refusé (403) à celui qui a déposé le fichier actuel (`FILEUSR` : dépôt ou
  dernier remplacement).
- `PUT /versions/:verid/reject` (`COMMENT` obligatoire) : `REJECTED`, conservée
  mais ni modifiable, ni rétablissable. L'auteur peut ainsi abandonner son
  brouillon.
- Un seul brouillon par fiche : tant qu'il existe, tout nouveau dépôt est
  refusé (409). Son fichier peut être remplacé.
- Le dépôt direct (sans `DRAFT`) reste possible : la validation n'est pas
  imposée par l'API.

`DRAFTVERNUM` (rédacteurs) sur une fiche = brouillon à valider ;
`AVAILDAT` = mise à disposition du document en vigueur, `MYACKVERNUM` =
dernière version confirmée par l'utilisateur (accueil du lecteur).

## Recherche

`GET /procedures?SEARCH=…` : chaque terme (accents/casse ignorés,
`French_CI_AI` ; expressions entre guillemets groupées) doit figurer dans
la référence, le titre, le résumé, le responsable, l'application, la catégorie, les
mots-clés **ou le texte de la version courante**. Tri par pertinence ;
`SNIPPET` = extrait du document autour de la première occurrence.

Extraction (`extract.js`, en arrière-plan après l'envoi, évènement
`procs.procedure.updated` à la fin) : PDF via `unpdf`, DOCX/ODT en lecture
XML directe, DOC/RTF via LibreOffice. Un PDF scanné sans couche texte est lu
par OCR (`ocr.js`, Tesseract) ; sans Tesseract, `TEXTSTATUS = EMPTY` (seules
ses métadonnées sont cherchables).
`PUT /versions/:verid/reindex` relance l'extraction. Avec `APPLY=true` sur une
version qui n'est pas en vigueur, son texte est aussi copié dans la version en
vigueur : la recherche porte dessus jusqu'au prochain remplacement du fichier en
vigueur, dépôt ou rétablissement de version.

Texte saisi à la main : `CONTENTTEXT` (500 000 caractères au plus) sur
`POST /procedures` (remplace l'extraction de la version 1 ; vide →
extraction) et `PUT /procedures/:prcid` (remplace le texte de la version
courante ; chaîne vide → aucun texte). Le journal trace la longueur, pas le
texte. Une réindexation, un remplacement de fichier ou le rétablissement d'une
version remplace le texte saisi par le texte extrait du document en vigueur
(au rétablissement, le texte existant est gardé si le document n'en fournit
pas, ex. PDF scanné).

## Référence

Générée par l'API à la création, jamais saisie (une valeur `REFCODE` envoyée
est ignorée) : `PROC-` + 3 lettres de la catégorie racine sans accents
(« Qualité » → `QUA`, application sans catégorie : `APP`) + numéro sur 3 chiffres, suivant
pour ce préfixe (fiches supprimées comprises : jamais réattribué), ex.
`PROC-QUA-001`. Figée ensuite, même si la fiche change de catégorie.
`sql/PROCS.refcodes.sql` attribue une référence aux fiches existantes qui
n'en ont pas.

## Routes (`/api/procs`)

| Méthode | Route | Droits |
|---|---|---|
| GET | `/me` | tous |
| GET | `/categories` (`?ALL=true` rédacteurs) | tous |
| POST / PUT | `/categories`, `/categories/:catid` | rédacteurs |
| DELETE | `/categories/:catid` (inutilisée seulement : ni procédure, corbeille comprise, ni sous-catégorie ; sinon 409 — `CANDELETE` dans `GET /categories`) | rédacteurs |
| GET | `/applications` (applications UNIS actives) | rédacteurs |
| GET | `/owners` (`POSITIONS` : postes et leur service, `USERS` : utilisateurs actifs — choix du responsable) | rédacteurs |
| GET | `/procedures` (`SEARCH`, `CATID`, + `STATUS`, `OVERDUE`, `NOTINDEXED`, `TOVALIDATE`, `DLTD` rédacteurs) | tous |
| POST | `/procedures` (multipart : champs + `file`) | rédacteurs |
| GET | `/procedures/:prcid` | tous (publiées) |
| PUT | `/procedures/:prcid` | rédacteurs |
| DELETE | `/procedures/:prcid` (`DLTD=false` = restaurer) | rédacteurs |
| PUT | `/procedures/:prcid/status` | rédacteurs |
| GET | `/procedures/:prcid/text` (`VERID` rédacteurs) | tous |
| GET | `/procedures/:prcid/history`, `/procedures/:prcid/readers` | rédacteurs |
| PUT | `/procedures/:prcid/acknowledge` | tous |
| POST | `/procedures/:prcid/versions` (multipart `file`, `COMMENT`, `PUBLISH`, `DRAFT`) | rédacteurs |
| PUT | `/versions/:verid/validate` (autre rédacteur que le déposant), `/versions/:verid/reject` (`COMMENT` obligatoire) | rédacteurs |
| PUT | `/versions/:verid/file` (multipart `file`, `COMMENT` obligatoire) : remplace le fichier d'une version sans en créer une nouvelle ; confirmations de lecture conservées, ancien fichier conservé (`PREVIOUSFILECODE` au journal) | rédacteurs |
| PUT | `/versions/:verid/restore`, `/versions/:verid/reindex` | rédacteurs |
| GET | `/versions/:verid/file` (`KIND=original|preview`, `DISPOSITION=inline|attachment`) | tous (versions validées d'une procédure visible ; brouillons et refusées : rédacteurs) |
| GET | `/history`, `/stats` | rédacteurs |
| POST | `/assistant/chat` (`Accept: text/event-stream` : réponse au fil de l'eau) | droit Unisson |
| GET | `/assistant/access` | tous |
| GET / DELETE | `/assistant/conversations`, `/assistant/conversations/:id` | droit Unisson |

Liens directs vers un document : gérés par le module **files**
(`POST /api/files/links` avec le jeton PROCS, ouverture publique
`GET /api/files/open/<jeton>[/<nom>]`, cf. `modules/files/links.js`). Les
règles propres aux procédures sont dans `fileLinks.js` : cible
`TARGET = { PRCID, VERNUM?, KIND? }` (sans `VERNUM` : version en vigueur à
l'ouverture) ; rédacteurs : durée au choix ou lien permanent ; lecteurs :
lien temporaire de `PROCS_LINK_TTL_DAYS` jours au plus (7 par défaut). Le
lien ne fonctionne que tant que la procédure est publiée (catégorie active),
et chaque ouverture est tracée dans PROCCONSULTS au nom de l'auteur du lien.

## Assistant Unisson

Module `assistant/`, même fonctionnement que FSA (`core/services/ai.agent.js`).
Outils en lecture seule : rechercher, lire (fiche et texte du document en
vigueur), lister les catégories, ouvrir une fiche à l'écran — toujours avec les
droits de l'utilisateur (un lecteur n'a que les procédures publiées).
`assistant/connaissances.md` décrit l'application : à tenir à jour quand elle
change.

Accès : permission sur l'application `UNS` (Unisson) dans users-manager.
Historique : base `AIASSISTANT`, `APPCOD = 'PROCS'`. Le texte lu par l'assistant
n'est pas compté comme une consultation.

Temps réel : `procs.procedure.created|updated|deleted|acknowledged`,
`procs.categories.updated` (préfixe `procs` → application `PROCS`).

Tests : `tests/unit/modules/procs/extract.test.js`,
`tests/integration/procs.routes.test.js`.
