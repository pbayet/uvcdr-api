# L'application Ticketing

## À quoi sert le Ticketing
Le Ticketing est l'application de l'Union des Vignerons des Côtes du Rhône (UVCDR) dans laquelle chacun adresse une demande ou signale un problème à un **service** de l'entreprise (informatique, maintenance…). Chaque demande est un **ticket**, traité par les membres du service concerné. Son numéro, en trois parties séparées par des « / », est attribué automatiquement à la création. Un numéro ne se devine jamais : il vient toujours d'un outil ou de l'utilisateur.

## Les personnes
- **Demandeur** (créateur) : la personne qui a créé le ticket.
- **Membres du service** : ils traitent les tickets adressés à leur service. Un ticket a un **service principal** et peut avoir des **services associés**, dont les membres ont les mêmes droits.
- **Personne assignée** : le membre du service qui prend le ticket en charge.
- **Personnes en copie** : elles suivent le ticket et reçoivent les mêmes emails que le demandeur.
- Les membres d'un **projet** voient aussi les tickets rattachés à ce projet.

Un utilisateur voit les tickets qu'il a créés, ceux qui lui sont assignés, ceux de ses services, de ses projets et ceux où il est en copie.

## Contenu d'un ticket
- **Titre** et **description** de la demande, pièces jointes éventuelles.
- **Statut** (colonne du tableau Kanban) et **priorité**.
- **Classification** (réservée au service principal) : catégorie et jusqu'à trois niveaux de sous-catégories.
- Les **catégories** et sous-catégories sont définies par les services (page « Catégories »), les **projets** par leurs créateurs (page « Projets ») : on choisit toujours parmi celles qui existent.
- **Planification** : dates de début et de fin prévues et réelles, ou temps prévu et temps réellement passé.
- **Commentaires** : publics (visibles par tous les intervenants) ou privés (visibles par leur seul auteur).
- **Tâches** (liste de choses à faire), **tickets liés** et **tickets fusionnés** : des tickets fusionnés partagent toujours le même statut.

## Le tableau Kanban et les statuts
Les tickets en cours sont affichés sur le tableau de bord sous forme de **Kanban** : une colonne par statut (Nouveau, En attente, Résolu, Clôturé, Annulé…). Changer le statut d'un ticket revient à le déplacer d'une colonne à l'autre.
- Les **membres d'un service** attribué au ticket peuvent le déplacer vers n'importe quel statut.
- Le **demandeur** peut seulement faire basculer son ticket entre **Résolu** et **Clôturé** (par exemple pour confirmer que sa demande est réglée).
- Mettre un ticket **En attente** demande un commentaire qui explique ce qui est attendu.
- Un ticket **Clôturé** ou **Annulé** depuis un certain temps est **clôturé définitivement** : il quitte le Kanban pour la page « Tickets clôturés », en consultation seule. Ce délai (30 jours par défaut) est fixé par le service principal du ticket.
- Un service peut aussi faire **clôturer automatiquement** ses tickets **résolus** après un délai de son choix (désactivé par défaut). Une note ajoutée par le demandeur après la résolution empêche cette clôture.
- Ces deux délais se règlent dans « Paramètres », onglet « Clôture », par les administrateurs membres du service. Ils valent pour tous les tickets de ce service, quel que soit le demandeur.
- Un ticket **supprimé** ne peut plus être déplacé que vers « Annulé » par un membre du service.

## Création d'un ticket
Un ticket se crée depuis le tableau de bord (bouton de création ou « + » de la colonne Nouveau) : titre, description, service destinataire, puis éventuellement priorité, pièces jointes, personnes en copie, projets. Les membres du service destinataire sont prévenus par email.

## Emails
Des emails partent à la création (membres du service), au changement de statut, à la clôture, à la suppression (demandeur) et à l'ajout d'un commentaire. Personne ne reçoit d'email pour sa propre action. Les changements rapprochés sont regroupés dans un seul email.

## Autres pages
- **Projets** : Kanban des tickets rattachés à un projet.
- **Tâches** : les tâches des tickets de l'utilisateur.
- **Calendrier** : planning des tickets (vue mois et Gantt).
- **Catégories** et **Statistiques** : réservées aux membres d'un service.
- **Paramètres** : préférences de l'utilisateur (emails) et, pour les administrateurs, gestion des services et de leurs membres.
