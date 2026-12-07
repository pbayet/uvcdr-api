module.exports = {
  apps: [
    {
      name: "UVCDR API DEV",
      script: "app.js",
      cwd: "./",
      instances: 1,
      exec_mode: "fork",
      // PM2 (comme nodemon) redémarre sur tout événement disque, pas sur un
      // changement de contenu : un Ctrl+S sur un fichier inchangé suffit.
      watch: true,
      // Mêmes exclusions que nodemon.json, plus .git : dès qu'ignore_watch est
      // renseigné, PM2 n'exclut plus les dossiers cachés et un commit, un checkout
      // ou un fetch redémarreraient l'API.
      ignore_watch: [
        ".git",
        "assets",
        "node_modules",
        "logs",
        "uploads",
        "temp",
        "tmp",
        "tests",
        "loadtest",
        "coverage",
        "api.http",
        "restart.trigger",
        "*.test.js",
      ],
      // Regroupe les rafales d'écritures (formatage à la sauvegarde, « Tout
      // enregistrer ») en un seul redémarrage.
      watch_delay: 1000,
      env: {
        NODE_ENV: "development",
        PORT: 3001,
        API_BASE_ROUTE: "api",
      },
      log_date_format: "", // OK
      time: false, // pas de timestamp PM2
      // log_type: "raw",  // au besoin, pour éviter tout formatage
    },
  ],
};
