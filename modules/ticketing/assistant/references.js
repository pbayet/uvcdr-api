import * as services from "../services.js";

/* ═══════════════════════════════════════════════════════════════
   Assistant IA Unisson — référentiels du Ticketing

   Tout ce que l'assistant peut attribuer à un ticket (personnes,
   catégories, projets) vient d'ici, c'est-à-dire des MÊMES sources que les
   listes déroulantes du formulaire de ticket côté front :
   - personnes : GET usersmanager (sp_GetUsers_JSON), utilisateurs actifs ;
   - catégories : GET ticketing/categories/my (catégories des services de
     l'utilisateur, fnCategoriesByUsrServices) ;
   - projets : GET ticketing/projects/my (projets créés par l'utilisateur
     ou auxquels il est associé), limités à ceux liés au service du ticket
     (Project.SRVIDS, cf. projectsForSelectedService côté front).
   Un libellé saisi librement est rapproché de ces listes ; s'il ne
   correspond à rien, ou à plusieurs éléments, rien n'est choisi : l'outil
   renvoie les possibilités. L'assistant ne crée jamais de catégorie, de
   projet ni de personne.
═══════════════════════════════════════════════════════════════ */

/** Majuscules sans accents, pour comparer des libellés saisis librement. */
export function normalize(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .trim();
}

/** Comparaison souple : sans accents, ponctuation ni espaces multiples. */
export function looseText(text) {
  return normalize(text)
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

/**
 * Éléments correspondant à un libellé saisi librement (code ou nom) :
 * correspondances exactes s'il y en a, sinon partielles (début, contenu,
 * ou tous les mots saisis présents).
 * @returns {object[]}
 */
export function matchAll(input, items, keysOf) {
  const wanted = looseText(input);
  if (!wanted) return [];
  const words = wanted.split(" ");
  const candidates = items.map((item) => ({
    item,
    keys: keysOf(item).map(looseText).filter(Boolean),
  }));
  const exact = candidates.filter((c) => c.keys.includes(wanted));
  if (exact.length) return exact.map((c) => c.item);
  return candidates
    .filter((c) =>
      c.keys.some((k) => {
        if (k.startsWith(wanted) || k.includes(wanted)) return true;
        const keyWords = k.split(" ");
        return words.every((w) => keyWords.includes(w));
      }),
    )
    .map((c) => c.item);
}

/**
 * Choisit UN élément d'après un libellé saisi librement (code ou nom) :
 * correspondance exacte d'abord, puis partielle si elle est unique.
 * @returns {object|null}
 */
export function pickOne(input, items, keysOf) {
  const found = matchAll(input, items, keysOf);
  return found.length === 1 ? found[0] : null;
}

/** Mémorise un chargement le temps de la requête (cf. buildTicketingUser). */
export function memo(user, key, load) {
  user.cache ??= new Map();
  if (!user.cache.has(key)) {
    const promise = load();
    // Un échec ne doit pas rester en cache pour l'appel suivant.
    promise.catch(() => user.cache?.delete(key));
    user.cache.set(key, promise);
  }
  return user.cache.get(key);
}

/* ─────────────────────────────────────────────
   Personnes
───────────────────────────────────────────── */

/** "Prénom Nom" d'un utilisateur (ligne de sp_GetUsers_JSON). */
export function personName(u) {
  return `${u.FSTNAM ?? ""} ${u.LSTNAM ?? ""}`.replace(/\s+/g, " ").trim();
}

/**
 * Utilisateurs actifs, comme la liste « Demandeur » / « En copie » du
 * formulaire (GET usersmanager). Import différé : le module usersmanager
 * n'est chargé que si l'assistant a besoin des personnes.
 */
export function loadPeople(user) {
  return memo(user, "people", async () => {
    const [{ getUsers }, { getCachedResult }, { formatUsers }] =
      await Promise.all([
        import("../../usersmanager/services.js"),
        import("../../../core/utils/request.utils.js"),
        import("../../usersmanager/utils.js"),
      ]);
    // Même clé de cache que GET usersmanager (usersmanager/controllers.js).
    const rows = await getCachedResult("usersmanager_all", async () =>
      formatUsers(await getUsers()),
    );
    return (rows ?? [])
      .filter((u) => u?.USRID && u.USRACTV !== false && personName(u))
      .map((u) => ({ USRID: u.USRID, NAME: personName(u), EMAIL: u.EMAIL ?? "" }));
  });
}

/**
 * Retrouve UNE personne d'après un nom (prénom et/ou nom, dans n'importe
 * quel ordre) ou une adresse email.
 * @returns {{ person: object } | { erreur: string, candidats?: string[] }}
 */
export function findPerson(input, people) {
  const found = matchAll(input, people, (p) => {
    const parts = p.NAME.split(" ");
    return [
      p.NAME,
      [...parts].reverse().join(" "),
      p.EMAIL,
      String(p.EMAIL).split("@")[0],
    ];
  });
  if (found.length === 1) return { person: found[0] };
  if (!found.length) {
    return { erreur: `Personne introuvable : « ${input} ».` };
  }
  return {
    erreur: `Plusieurs personnes correspondent à « ${input} » : demande laquelle.`,
    candidats: found.slice(0, 8).map((p) => p.NAME),
  };
}

/* ─────────────────────────────────────────────
   Catégories (catégorie > sous-catégories 1, 2, 3)
───────────────────────────────────────────── */

/**
 * Arbre des catégories des services de l'utilisateur, comme le formulaire
 * (GET ticketing/categories/my) : [{ id, name, children: [...] }].
 */
export function loadMyCategories(user) {
  return memo(user, "categories", async () => {
    const rows = user.USRID
      ? await services.getCategoriesByUserServices(user.USRID)
      : [];
    const roots = new Map();
    const child = (parent, id, name) => {
      if (id == null) return null;
      parent.children ??= new Map();
      if (!parent.children.has(id)) parent.children.set(id, { id, name: name ?? "" });
      return parent.children.get(id);
    };
    for (const row of rows ?? []) {
      if (row.CATID == null) continue;
      if (!roots.has(row.CATID)) {
        roots.set(row.CATID, { id: row.CATID, name: row.CATNAM ?? "" });
      }
      const sc1 = child(roots.get(row.CATID), row.SC1ID, row.SC1NAM);
      const sc2 = sc1 && child(sc1, row.SC2ID, row.SC2NAM);
      if (sc2) child(sc2, row.SC3ID, row.SC3NAM);
    }
    const toList = (map) =>
      [...(map?.values() ?? [])].map((n) => ({
        id: n.id,
        name: n.name,
        children: toList(n.children),
      }));
    return toList(roots);
  });
}

const LEVEL_LABELS = ["catégorie", "sous-catégorie 1", "sous-catégorie 2", "sous-catégorie 3"];

/**
 * Résout un chemin de catégorie saisi librement ([catégorie, sc1, sc2,
 * sc3], niveaux vides en fin de liste) dans l'arbre existant. Chaque niveau
 * doit exister SOUS le niveau précédent. Si le dernier niveau donné a des
 * sous-catégories, il faut aussi en choisir une (comme le formulaire, qui
 * exige au moins la sous-catégorie 1) : `a_preciser` renvoie les choix.
 * @returns {{ ids: number[], names: string[] }
 *   | { erreur: string, niveau: string, choix: string[], a_preciser?: boolean }}
 */
export function resolveCategoryPath(levels, tree) {
  const ids = [];
  const names = [];
  let options = tree;
  for (let i = 0; i < levels.length; i++) {
    const wanted = levels[i];
    if (!wanted) break;
    const found = matchAll(wanted, options, (n) => [n.name]);
    if (found.length !== 1) {
      return {
        erreur: found.length
          ? `« ${wanted} » correspond à plusieurs ${LEVEL_LABELS[i]}s : demande laquelle.`
          : `« ${wanted} » n'est pas une ${LEVEL_LABELS[i]} existante${i ? ` de « ${names.at(-1)} »` : ""}. N'en invente pas : choisis dans la liste ou demande à l'utilisateur.`,
        niveau: LEVEL_LABELS[i],
        choix: (found.length ? found : options).map((n) => n.name),
      };
    }
    ids.push(found[0].id);
    names.push(found[0].name);
    options = found[0].children;
  }
  // Sous-catégorie 1 obligatoire dès qu'une catégorie est choisie (si la
  // catégorie en a), comme dans le formulaire.
  if (ids.length === 1 && options.length) {
    return {
      erreur: `Précise la sous-catégorie de « ${names[0]} ».`,
      a_preciser: true,
      niveau: LEVEL_LABELS[1],
      choix: options.map((n) => n.name),
    };
  }
  return { ids, names };
}

/** Chemins complets « Catégorie > SC1 > SC2 > SC3 » de l'arbre. */
export function categoryPaths(tree, prefix = []) {
  return tree.flatMap((n) => {
    const path = [...prefix, n.name];
    return n.children.length ? categoryPaths(n.children, path) : [path.join(" > ")];
  });
}

/* ─────────────────────────────────────────────
   Projets
───────────────────────────────────────────── */

/**
 * Projets de l'utilisateur (créés ou associés, GET ticketing/projects/my)
 * avec les services qui leur sont liés (SRVIDS).
 */
export function loadMyProjects(user) {
  return memo(user, "projects", async () => {
    const rows = user.USRID ? await services.getUserProjects(user.USRID) : [];
    return (rows ?? []).map((p) => ({
      PRJID: p.PRJID,
      NAME: p.NAME ?? "",
      ACTIVE: p.ACTIVE == null ? true : Boolean(p.ACTIVE),
      SRVIDS: String(p.SRVIDS ?? "")
        .split(",")
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    }));
  });
}

/** Projets proposables pour un ticket du service SRVID (cf. front). */
export function projectsForService(projects, SRVID) {
  return projects.filter(
    (p) => p.ACTIVE && SRVID != null && p.SRVIDS.includes(Number(SRVID)),
  );
}
