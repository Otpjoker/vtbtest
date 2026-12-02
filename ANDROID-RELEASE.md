# Signature de l'APK VTB

Le workflow `.github/workflows/android-release.yml` génère un APK signé. La clé privée doit rester secrète et être conservée durablement : toutes les mises à jour doivent utiliser la même clé.

## 1. Générer une clé (une seule fois)

Dans PowerShell, avec Java installé :

```powershell
keytool -genkeypair -v -keystore vtb-release.jks -alias vtb -keyalg RSA -keysize 2048 -validity 10000
```

Conserve le fichier `vtb-release.jks` et ses mots de passe dans un endroit sûr. Ne le committe jamais sur GitHub.

## 2. Copier la clé en Base64

Depuis le dossier où se trouve le fichier :

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes(".\vtb-release.jks")) | Set-Clipboard
```

## 3. Ajouter les secrets GitHub

Dans le dépôt `Otpjoker/VTB-Android` : Settings → Secrets and variables → Actions → New repository secret.

Créer ces quatre secrets :

- `ANDROID_KEYSTORE_BASE64` : valeur Base64 copiée
- `ANDROID_KEYSTORE_PASSWORD` : mot de passe du keystore
- `ANDROID_KEY_ALIAS` : `vtb`
- `ANDROID_KEY_PASSWORD` : mot de passe de la clé

Ne partage aucun de ces secrets dans la conversation.

## 4. Compiler

Dans Actions → Build VTB signed Android APK → Run workflow. Après réussite, télécharger l'artifact `VTB-Android-release`, qui contient `VTB-Android-release.apk`.

Pour les futures versions, réutiliser impérativement la même clé de signature.
