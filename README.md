# VTB Android

Projet Android séparé pour empaqueter l'application web VTB avec Capacitor.

## Structure attendue

Déposer à la racine du dépôt les fichiers de l'application VTB :

- `index.html`
- `assets/`
- `css/`
- `data/`
- `js/`
- `vendor/`
- `manifest.json` et `service-worker.js` si présents

Ne pas ajouter de sauvegardes personnelles, exports de visites, bases de données ou secrets.

## Générer l'APK

1. Ajouter les fichiers de VTB à la racine du dépôt.
2. Ouvrir l'onglet **Actions**.
3. Lancer **Build VTB Android APK** avec **Run workflow**, ou pousser un commit sur `main`.
4. Télécharger l'artefact **VTB-Android-debug** à la fin de l'exécution.

L'APK généré est une version de test Android (debug).
