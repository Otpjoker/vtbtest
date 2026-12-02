// Enregistrement + mise à jour automatique du Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    if (hadController) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!reloading) { reloading = true; window.location.reload(); }
      });
    }
    try {
      const registration = await navigator.serviceWorker.register('service-worker.js');
      await registration.update();
    } catch (err) {
      console.warn('SW non enregistré / mise à jour :', err);
    }
  });
}
