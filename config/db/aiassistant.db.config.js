import { makeConnectionConfigGetter } from "../../core/utils/dbConfigFactory.js";

// Base commune à toutes les applications : historique des conversations de
// l'assistant IA Unisson (tables AICONV / AIMSG, cf.
// core/sql/AIASSISTANT.tables.sql et core/services/ai.history.service.js).
export const getConnectionConfig = makeConnectionConfigGetter("aiassistant");
