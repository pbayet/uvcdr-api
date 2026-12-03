# L'application FSA (Fiche de Suivi d'Articles)

## À quoi sert la FSA
La FSA est l'application de l'Union des Vignerons des Côtes du Rhône (UVCDR) dans laquelle les commerciaux décrivent l'article qu'un client veut commander : le client, le vin, le conditionnement et les matières sèches (bouteille, étiquette, bouchon, capsule, carton…), les volumes et les prix. Cette demande passe ensuite par un circuit de validation entre plusieurs services de l'entreprise. Les références produits et clients viennent de Sage X3.

Chaque demande est un **dossier** (les utilisateurs disent aussi « fiche » : c'est la même chose). Son numéro a la forme `TYPE/POSTE/AAMMJJss/COMPTEUR` (type de demande, poste du gestionnaire, date, compteur sur 5 chiffres). Un utilisateur peut ne citer que la fin du numéro (« le dossier 125 ») : il faut alors chercher le dossier. Un numéro ne se devine jamais : il vient toujours d'un outil ou de l'utilisateur.

## Les personnes
- **Gestionnaire** (ou créateur) : il crée le dossier, le remplit et l'envoie pour validation.
- **Demandeur** : la personne pour qui le dossier est créé (souvent le gestionnaire lui-même).
- **Valideurs** : les membres des services qui doivent donner leur avis.
- Un utilisateur peut « agir en tant que » un autre poste auquel il est rattaché (cas d'un remplacement).

## Contenu d'un dossier
1. **En-tête** : nom du dossier, type de demande, innovation (oui/non), notes générales.
2. **Client** : raison sociale (client Sage X3 existant ou saisi librement), pays, activité, contact.
3. **Vrac** (le vin) : marque, gamme, appellation, couleur, cépage, qualité, typologie, spec typologie, millésime, château/domaine, désalcoolisation partielle, copeaux de chêne, médaille.
4. **Nomenclature** : le conditionnement (catégorie, format, coefficient US/UC), puis la liste des **matières sèches**. Chaque ligne a une catégorie, un article et une note éventuelle. Un « article personnalisé » est un article qui n'existe pas encore dans Sage X3. La nomenclature peut être reprise d'un produit existant (code PFI ou BIB).
5. **Informations** : date de mise à disposition client, volumes en cols (année N, N+1, N+2, volume par tirage), prix en euros (N, N+1, N+2), prix de vente consommateur, franco, frais de cliché/de forme, autres frais administratifs. Une fois le dossier envoyé, son gestionnaire ou son demandeur peut saisir un **tarif révisé** par année ; le contrôle de gestion est alors prévenu.
6. **Pièces jointes** : fichiers et liens (SharePoint, Drive, réseau). Pour certains produits, au moins une pièce jointe est obligatoire.

Champs obligatoires avant l'envoi : client (raison sociale, contact, pays), vin (catégorie, format, appellation, cépage, couleur, gamme, marque, qualité, typologie), coefficient US/UC, date de mise à disposition, volume et prix de l'année N.

## Les statuts d'un dossier
- **Brouillon** : en cours de saisie, pas encore envoyé. Seul un brouillon sans validation est modifiable.
- **En attente de validation** : envoyé ; les services concernés doivent donner leur avis. Le dossier n'est plus modifiable.
- **Validé** : tous les services dont l'avis est requis ont validé.
- **Refusé** : au moins un service requis a refusé (un seul refus suffit).
- **Archivé** : un dossier validé ou refusé passe automatiquement en archives après un délai fixé par l'administrateur (90 jours par défaut). On affiche aussi son statut final (Validé ou Refusé), ou « Non finalisé ».
- **Validé partiellement** : ce n'est pas un vrai statut, c'est un filtre. Un service a rendu une validation partielle ; le dossier reste « En attente de validation ».
- **Corbeille** : un dossier supprimé va dans la corbeille, d'où il peut être restauré pendant un certain délai. Un dossier archivé ne peut pas être supprimé.
- **Dossier historique** : dossier repris de l'ancienne application FSA.

## Le circuit de validation
1. Le gestionnaire envoie le dossier : il passe « En attente de validation » et les valideurs reçoivent un email.
2. Les services qui doivent valider sont déterminés automatiquement, dossier par dossier, par des **conditions** sur le contenu du dossier, paramétrées par l'administrateur. Il n'y a **pas d'ordre imposé** entre les services.
3. Chaque service donne un **avis** (la « pré-validation » du service) : **Validé**, **Refusé** ou **Validation partielle**. Une note est obligatoire pour un refus ou une validation partielle. Le valideur peut joindre des fichiers et des liens.
4. Seul le **dernier avis** de chaque service compte. Un valideur peut modifier ou supprimer l'avis de son service tant que le dossier n'est pas archivé ; un avis supprimé remet le service « en attente ».
5. Un service dont l'avis n'est pas requis peut quand même donner un avis **à titre informatif**, sans effet sur le statut.
6. Un avis peut être mis **en alerte** : son commentaire doit absolument être lu. L'alerte vise tout le monde, le gestionnaire du dossier, un service précis ou son auteur.
7. Au-delà du délai de validation fixé par l'administrateur, le service est **en retard**. Une relance par email part chaque jour à 10 h aux valideurs qui ont des dossiers en attente. La Direction n'est relancée que lorsque tous les autres services requis ont donné leur avis.
8. **En cas de refus**, le dossier n'est pas renvoyé : le gestionnaire lit la note du service, **duplique** le dossier, le corrige et envoie le nouveau.

## Les services valideurs
Les services valideurs sont notamment : DEVELOPPEMENT, FINANCIER (affiché « Contrôle de gestion »), OENOLOGIE, QUALITE, DIRECTION et MARKETING. La liste exacte est paramétrée dans l'application (Paramètres > Gestionnaires) : l'outil dossiers_en_attente_service la renvoie si un service est inconnu.

## Vocabulaire
- **Dossier / fiche** : une demande d'article.
- **Pré-validation** : l'avis d'un service.
- **Matières sèches** : les composants du conditionnement (bouteille, étiquette, contre-étiquette, bouchon, capsule, carton…).
- **Vrac** : le vin lui-même.
- **Coefficient US/UC** : coefficient du conditionnement, saisi dans la nomenclature. Les articles étiquette et contre-étiquette (codes ETC et CET) sont interdits avec un coefficient de 12.
- **Mise à disposition** : la date de mise à disposition client, au minimum 60 jours après la date de saisie.
