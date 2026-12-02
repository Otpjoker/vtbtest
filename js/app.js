        const VTB_VERSION = '1.1.20';
        const vtbCountLabel = (count, singular, plural) => `${count} ${count === 1 ? singular : plural}`;
        const vtbAgentsLabel = value => {
            const names = String(value || '').split(/\s*(?:,|;|\bet\b)\s*/i).filter(Boolean);
            return names.length > 1 ? 'Agents visiteurs' : 'Agent visiteur';
        };
        document.addEventListener('input', event => {
            if (event.target.name === 'agents') { const label = document.getElementById('agentsLabel'); if (label) label.textContent = vtbAgentsLabel(event.target.value); }
            if (event.target.name === 'inspecteur_final') { const label = document.getElementById('inspecteurLabel'); if (label) { const count = String(event.target.value || '').split(/\s*(?:,|;|\bet\b)\s*/i).filter(Boolean).length; label.textContent = count > 1 ? 'Inspecteurs' : 'Inspecteur'; } }
        });
        // Le référentiel est fourni avec l'appli (data/referentiel.json, mis en cache par le service worker)
        // et recopié dans IndexedDB (object store "referentielStore") : voir applyEmbeddedReferentiel().
        // Usage 100% hors ligne dès la première ouverture réussie avec du réseau.
        // EB directement rattaché à l'équipement (confirmé par l'adresse CODE_BA dans l'export Patrimoine).
        // Les autres EB du même site restent identifiés comme rattachements de site.
        const EB_DIRECT_BY_EQUIPMENT = {
            '1129': ['127863', '127859', '127857', '50867'],
            '1172': ['50867']
        };
        let referentiel = [];

        let currentStep = 0; // 0 = Dashboard
        const totalSteps = 4;
        let db;
        let currentInspectionId = null; // ID de l'inspection en cours d'édition

        // ====================================================
        // UI : BOTTOM SHEETS (remplacent prompt() / confirm())
        // uiConfirm(msg, {title, okLabel, cancelLabel, danger}) -> Promise<boolean>
        // uiPrompt(msg, {value, placeholder, chips[], okLabel, maxLength}) -> Promise<string|null>
        //   (null = annulé ; un tap sur une "chip" valide directement)
        // Tout le texte passe par textContent : aucune injection HTML possible.
        // ====================================================
        function uiDialog(o) {
            return new Promise(resolve => {
                const prevFocus = document.activeElement;
                const openedAt = Date.now();
                const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
                const bd = mk('div', 'ui-bd');
                const sh = mk('div', 'ui-sheet');
                sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true');
                if (o.title) sh.appendChild(mk('div', 'ui-title', o.title));
                if (o.message) sh.appendChild(mk('div', 'ui-msg', o.message));
                let done = false, field = null;
                // Android : le clavier réduit le visual viewport, pas toujours le viewport CSS.
                // Recale la bottom-sheet au-dessus du clavier (Chrome et WebView/Capacitor).
                const vv = window.visualViewport;
                const syncViewport = () => {
                    if (!vv) return;
                    bd.style.top = vv.offsetTop + 'px';
                    bd.style.height = vv.height + 'px';
                    bd.style.bottom = 'auto';
                    sh.style.maxHeight = Math.max(180, Math.min(window.innerHeight * 0.9, vv.height * 0.88)) + 'px';
                };
                const finish = v => {
                    if (done) return; done = true;
                    document.removeEventListener('keydown', onKey, true);
                    if (vv) { vv.removeEventListener('resize', syncViewport); vv.removeEventListener('scroll', syncViewport); }
                    window.removeEventListener('resize', syncViewport);
                    bd.classList.remove('open'); setTimeout(() => bd.remove(), 200);
                    try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (e) {}
                    resolve(v);
                };
                if (o.input) {
                    if (o.input.chips && o.input.chips.length) {
                        const row = mk('div', 'ui-chips');
                        o.input.chips.forEach(t => { const b = mk('button', 'ui-chip', t); b.type = 'button'; b.onclick = () => finish(t); row.appendChild(b); });
                        sh.appendChild(row);
                    }
                    field = mk('input', 'ui-in'); field.type = 'text';
                    field.value = o.input.value || ''; field.placeholder = o.input.placeholder || '';
                    field.maxLength = o.input.maxLength || 200; field.enterKeyHint = 'done';
                    sh.appendChild(field);
                }
                const btns = mk('div', 'ui-btns');
                const cancel = mk('button', 'ui-btn ui-cancel', o.cancelLabel || 'Annuler'); cancel.type = 'button';
                const ok = mk('button', 'ui-btn ui-ok' + (o.danger ? ' danger' : ''), o.okLabel || 'OK'); ok.type = 'button';
                cancel.onclick = () => finish(field ? null : false);
                ok.onclick = () => finish(field ? field.value.trim() : true);
                btns.append(cancel, ok); sh.appendChild(btns); bd.appendChild(sh);
                // Garde anti "tap fantôme" : le relâchement du doigt qui a ouvert la feuille ne doit pas la fermer
                bd.addEventListener('click', e => { if (e.target === bd && Date.now() - openedAt > 450) cancel.onclick(); });
                const onKey = e => {
                    if (e.key === 'Escape') { e.stopPropagation(); cancel.onclick(); }
                    else if (e.key === 'Enter' && field && e.target === field) { e.preventDefault(); ok.onclick(); }
                };
                document.addEventListener('keydown', onKey, true);
                document.body.appendChild(bd);
                syncViewport();
                if (vv) { vv.addEventListener('resize', syncViewport); vv.addEventListener('scroll', syncViewport); }
                window.addEventListener('resize', syncViewport);
                requestAnimationFrame(() => bd.classList.add('open'));
                // Confirmation : focus sur "Annuler" (choix sûr) ; saisie : focus sur le champ
                setTimeout(() => { (field || cancel).focus({ preventScroll: true }); if (field) field.select(); }, 250);
            });
        }
        const uiConfirm = (message, o = {}) => uiDialog(Object.assign({ message }, o));
        const uiPrompt = (message, o = {}) => uiDialog({ message, okLabel: o.okLabel || 'Valider', input: o });

        // ====================================================
        // SÉCURITÉ : échappement HTML complet (guillemets inclus → sûr en attribut)
        // ====================================================
        function escapeHtml(str) {
            return String(str == null ? '' : str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        }

        // Identifiants autorisés (injectés dans des onclick="...('id')") : lettres, chiffres, _ . : -
        const SAFE_ID_RE = /^[\w.:\-]{1,80}$/;
        // Contrôle d'un JSON importé : taille, identifiants dangereux, profondeur. Retourne un message d'erreur ou null.
        function validateImportedInspection(raw) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'structure inattendue';
            const ID_KEYS = new Set(['id', 'nodeId', 'imageId', 'photoId']);
            let bad = null, visited = 0;
            const walk = (o, d, isRoot) => {
                if (bad || o === null || typeof o !== 'object') return;
                if (d > 40 || ++visited > 200000) { bad = 'données trop profondes ou trop volumineuses'; return; }
                if (Array.isArray(o)) { o.forEach(x => walk(x, d + 1, false)); return; }
                for (const k of Object.keys(o)) {
                    if (isRoot && k === 'photos') continue; // dictionnaire id -> base64
                    const v = o[k];
                    if (ID_KEYS.has(k) && v != null && !(typeof v === 'string' && SAFE_ID_RE.test(v))) { bad = 'identifiant invalide'; return; }
                    walk(v, d + 1, false);
                }
            };
            walk(raw, 0, true);
            if (!bad) ['nodeData', 'photoAnnotations'].forEach(k => {
                if (raw[k] && typeof raw[k] === 'object') Object.keys(raw[k]).forEach(id => { if (!SAFE_ID_RE.test(id)) bad = 'identifiant invalide'; });
            });
            if (!bad && raw.tree && (typeof raw.tree !== 'object' || typeof raw.tree.label !== 'string')) bad = 'arborescence invalide';
            return bad;
        }

        // Construit une ligne EB identique pour les nouvelles visites et les visites restaurées.
        function buildEBItem(value, dataId = '', checked = false, name = 'element_bati_lib', isDirect = false) {
            const wrapper = document.createElement('label');
            wrapper.className = 'eb-checkbox-item' + (name === 'element_ae_lib' ? ' ae-checkbox-item' : ' eb-building-item' + (isDirect ? ' is-direct' : ' is-site')) + (checked ? ' is-checked' : '');
            const cb = document.createElement('input');
            cb.type = 'checkbox'; cb.name = name; cb.value = value;
            cb.checked = !!checked;
            if (dataId) cb.dataset.id = dataId;
            cb.addEventListener('change', () => {
                wrapper.classList.toggle('is-checked', cb.checked);
                updateEBId();
            });

            const content = document.createElement('span');
            content.className = 'eb-item-content';
            const raw = String(value || '');

            if (name === 'element_ae_lib') {
                const split = raw.indexOf('>');
                if (split > 0) {
                    const code = document.createElement('span');
                    code.className = 'eb-code ae-code';
                    code.textContent = raw.slice(0, split).trim();
                    const title = document.createElement('span');
                    title.className = 'eb-item-title';
                    title.textContent = raw.slice(split + 1).trim();
                    content.append(code, title);
                } else {
                    content.textContent = raw;
                }
            } else {
                const colon = raw.indexOf(':');
                const slash = raw.lastIndexOf('/');
                if (colon > 0) {
                    const code = document.createElement('span');
                    code.className = 'eb-code';
                    code.textContent = raw.slice(0, colon).trim();

                    const details = raw.slice(colon + 1, slash > colon ? slash : raw.length).trim();
                    const address = slash > colon ? raw.slice(slash + 1).trim() : '';
                    const dash = details.indexOf(' - ');
                    const title = document.createElement('span');
                    title.className = 'eb-item-title';
                    title.textContent = dash > 0 ? details.slice(0, dash).trim() : details;
                    content.append(code, title);

                    if (dash > 0) {
                        const sub = document.createElement('span');
                        sub.className = 'eb-item-subtitle';
                        sub.textContent = details.slice(dash + 3).trim();
                        content.append(sub);
                    }
                    if (address) {
                        const addr = document.createElement('span');
                        addr.className = 'eb-item-address';
                        addr.textContent = address;
                        content.append(addr);
                    }
                } else {
                    const splitAt = raw.indexOf(' - ');
                    if (splitAt > 0) {
                        const code = document.createElement('span');
                        code.className = 'eb-code';
                        code.textContent = raw.slice(0, splitAt);
                        const title = document.createElement('span');
                        title.className = 'eb-item-title';
                        title.textContent = raw.slice(splitAt + 3);
                        content.append(code, title);
                    } else {
                        content.textContent = raw;
                    }
                }
            }
            wrapper.append(cb, content);
            return wrapper;
        }
        function ensureEBControls() {
            const list = document.getElementById('f_element_bati_list');
            if (!list) return null;
            let controls = document.getElementById('eb-list-controls');
            if (!controls) {
                controls = document.createElement('div');
                controls.id = 'eb-list-controls';
                controls.className = 'eb-list-controls';
                const count = document.createElement('span');
                count.id = 'eb-selected-count';
                count.className = 'eb-selected-count';
                const toggle = document.createElement('button');
                toggle.type = 'button';
                toggle.id = 'eb-toggle-all';
                toggle.className = 'eb-toggle-all';
                toggle.addEventListener('click', () => {
                    const boxes = Array.from(list.querySelectorAll('input[type="checkbox"]'));
                    const shouldCheck = boxes.some(cb => !cb.checked);
                    boxes.forEach(cb => { cb.checked = shouldCheck; });
                    updateEBId();
                });
                controls.append(count, toggle);
                list.insertAdjacentElement('afterend', controls);
            }
            return controls;
        }

        // Liste déroulante des éléments bâtis : on ne restaure que des <option> reconstruites par le DOM
        // (l'ancien code réinjectait du HTML brut stocké en base ou importé = faille XSS).
        function restoreEBOptions(html, selectedValues = [], listId = 'f_element_bati_list', name = 'element_bati_lib') {
            const list = document.getElementById(listId);
            if (!list) return;
            const doc = new DOMParser().parseFromString('<div>' + String(html || '') + '</div>', 'text/html');
            const frag = document.createDocumentFragment();
            const oldOptions = Array.from(doc.querySelectorAll('option')).filter(o => o.value && o.value.trim());
            const oldChecks = Array.from(doc.querySelectorAll('input[type="checkbox"]'));
            const entries = oldChecks.length ? oldChecks.map(o => ({value:o.value, checked:o.hasAttribute('checked'), dataId:o.dataset.id})) : oldOptions.map(o => ({value:o.value, checked:o.selected || o.hasAttribute('selected'), dataId:o.dataset.id}));
            const selected = Array.isArray(selectedValues) ? selectedValues : (selectedValues == null || selectedValues === '' ? [] : [selectedValues]);
            entries.forEach(o => {
                frag.appendChild(buildEBItem(o.value, o.dataId, o.checked || selected.includes(o.value), name));
            });
            list.replaceChildren(frag);
            updateEBId(false);
        }

        // ====================================================
        // ROBUSTESSE TERRAIN : stockage persistant + sauvegarde si l'app passe en arrière-plan
        // ====================================================
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // évite l'éviction iOS/Android
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDataDebounced(true); });
        window.addEventListener('pagehide', () => saveDataDebounced(true));
        window.addEventListener('load', () => {
            if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(e => {
                if (e.quota && e.usage / e.quota > 0.8) showToast('Stockage presque plein : exportez puis supprimez d’anciennes visites.', 'error');
            }).catch(() => {});
        });

        // ----------------------------------------------------
        // LOGIQUE REFERENTIEL : PERSISTANCE
        // ----------------------------------------------------
        function loadReferentielFromDB() {
            if (!db) return;
            const tx = db.transaction("referentielStore", "readonly");
            const req = tx.objectStore("referentielStore").get("main");
            req.onsuccess = function (e) {
                if (e.target.result) {
                    referentiel = e.target.result.data || [];
                }
                updateReferentielStatus(e.target.result ? e.target.result.syncedAt : null);
                applyEmbeddedReferentiel(); // applique le fichier data/referentiel.json s'il est nouveau
            };
        }

        // ----------------------------------------------------
        // RÉFÉRENTIEL INTÉGRÉ À L'APPLI (data/referentiel.json)
        // Règle : un NOUVEAU fichier déployé remplace le référentiel de la tablette (une seule fois).
        // Détection du changement par empreinte (SHA-256) : rien à numéroter à la main.
        // ----------------------------------------------------
        async function referentielFingerprint(text) {
            if (window.crypto && crypto.subtle) {
                const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
                return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
            }
            return 'len-' + text.length; // repli rare (contexte non sécurisé)
        }
        async function applyEmbeddedReferentiel() {
            try {
                const res = await fetch('data/referentiel.json');
                if (!res.ok) return;                       // fichier absent : on garde l'existant
                const text = await res.text();
                const hash = await referentielFingerprint(text);

                // Empreinte du dernier fichier intégré déjà appliqué
                const meta = await new Promise((resolve, reject) => {
                    const r = db.transaction("referentielStore", "readonly").objectStore("referentielStore").get("embeddedMeta");
                    r.onsuccess = () => resolve(r.result || null);
                    r.onerror = () => reject(r.error);
                });
                if (meta && meta.hash === hash) return;    // déjà à jour

                const data = JSON.parse(text);
                if (!Array.isArray(data) || data.length === 0) throw new Error("fichier intégré vide ou invalide");

                // Les deux écritures dans UNE transaction : tout ou rien
                const now = Date.now();
                await new Promise((resolve, reject) => {
                    const tx = db.transaction("referentielStore", "readwrite");
                    const st = tx.objectStore("referentielStore");
                    st.put({ id: "main", data: data, syncedAt: now, source: "embedded" });
                    st.put({ id: "embeddedMeta", hash: hash, appliedAt: now });
                    tx.oncomplete = resolve;
                    tx.onerror = () => reject(tx.error);
                    tx.onabort = () => reject(tx.error || new Error("transaction annulée"));
                });
                referentiel = data;
                updateReferentielStatus(now);
                showToast("Référentiel mis à jour : " + vtbCountLabel(data.length, "établissement", "établissements") + ".");
            } catch (err) {
                // Hors ligne / fichier non mis en cache / JSON invalide : on garde le référentiel actuel
                console.warn("Référentiel intégré non appliqué :", err);
            }
        }

        function updateReferentielStatus(syncedAt) {
            const el = document.getElementById('referentielStatus');
            if (!el) return;
            if (!referentiel || referentiel.length === 0) {
                el.textContent = "Aucun référentiel chargé pour le moment.";
                return;
            }
            const dateStr = syncedAt ? new Date(syncedAt).toLocaleString('fr-FR') : "date inconnue";
            el.textContent = vtbCountLabel(referentiel.length, "établissement", "établissements") + " — mis à jour le "  + dateStr;
        }

        // ----------------------------------------------------
        // LOGIQUE REFERENTIEL : RECHERCHE ET GPS
        // ----------------------------------------------------
        function getDistance(lat1, lon1, lat2, lon2) {
            const R = 6371e3;
            const φ1 = lat1 * Math.PI/180;
            const φ2 = lat2 * Math.PI/180;
            const Δφ = (lat2-lat1) * Math.PI/180;
            const Δλ = (lon2-lon1) * Math.PI/180;
            const a = Math.sin(Δφ/2) * Math.sin(Δφ/2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ/2) * Math.sin(Δλ/2);
            const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
            return Math.round(R * c);
        }

        function populateForm(item) {
            document.getElementById('f_etablissement').value = item.designation || '';
            document.getElementById('f_code').value = item.code || '';
            document.getElementById('f_adresse').value = item.adresse || '';
            const list = document.getElementById('f_element_bati_list');
            list.replaceChildren();
            document.getElementById('f_element_bati_id').value = '';
            if(item.lib && item.ids) {
                const libs = item.lib.split(';'), ids = item.ids.split(';');
                const directIds = new Set(EB_DIRECT_BY_EQUIPMENT[String(item.code)] || []);
                const ebItems = libs.map((libText, index) => ({
                    label: libText,
                    id: String(ids[index] || ''),
                    originalIndex: index,
                    order: (String(libText).match(/\bEB\s*0*(\d+)/i) || [])[1]
                }));
                ebItems.sort((a, b) => {
                    if (a.order == null && b.order == null) return a.originalIndex - b.originalIndex;
                    if (a.order == null) return 1;
                    if (b.order == null) return -1;
                    return Number(a.order) - Number(b.order) || a.originalIndex - b.originalIndex;
                });
                ebItems.forEach(({ label, id }) => {
                    list.appendChild(buildEBItem(label, id, false, 'element_bati_lib', directIds.has(id)));
                });
            } else {
                const empty = document.createElement('p');
                empty.className = 'referentiel-empty';
                empty.textContent = 'Aucun élément bâti au référentiel pour ce site';
                list.appendChild(empty);
            }
            const aeList = document.getElementById('f_aire_ext_list');
            if (aeList) {
                aeList.replaceChildren();
                if (item.ae_lib && item.ae_ids) {
                    const labels = item.ae_lib.split(';'), ids = item.ae_ids.split(';');
                    const seenAEs = new Set();
                    labels.forEach((label, index) => {
                        const aeId = String(ids[index] || '').trim();
                        const key = aeId ? 'id:' + aeId : 'label:' + String(label).trim().toLowerCase();
                        if (seenAEs.has(key)) return;
                        seenAEs.add(key);
                        aeList.appendChild(buildEBItem(label, aeId, false, 'element_ae_lib'));
                    });
                } else {
                    const p = document.createElement('p');
                    p.className = 'referentiel-empty';
                    p.textContent = 'Aucune aire extérieure au référentiel pour ce site';
                    aeList.appendChild(p);
                }
            }
            updateEBId(false);
            document.getElementById('autocompleteList').style.display = 'none';
            document.getElementById('searchInput').value = '';
            saveData();
        }
        function selectedEBs() {
            return Array.from(document.querySelectorAll('#f_element_bati_list input[type="checkbox"]:checked'))
                .map(cb => ({ label: cb.value, dataId: cb.dataset.id || '' }));
        }
        function selectedAEs() {
            return Array.from(document.querySelectorAll('#f_aire_ext_list input[type="checkbox"]:checked'))
                .map(cb => ({ label: cb.value, dataId: cb.dataset.id || '' }));
        }
        function updateEBId(save = true) {
            const selected = selectedEBs();
            const hidden = document.getElementById('f_element_bati_id');
            if (hidden) hidden.value = JSON.stringify(selected.map(o => o.dataId));
            const list = document.getElementById('f_element_bati_list');
            if (list) {
                ensureEBControls();
                list.querySelectorAll('.eb-checkbox-item').forEach(item => {
                    const cb = item.querySelector('input[type="checkbox"]');
                    item.classList.toggle('is-checked', !!(cb && cb.checked));
                });
                const count = document.getElementById('eb-selected-count');
                const toggle = document.getElementById('eb-toggle-all');
                const boxes = Array.from(list.querySelectorAll('input[type="checkbox"]'));
                if (count) count.textContent = selected.length + (selected.length > 1 ? ' éléments bâtis sélectionnés' : ' élément bâti sélectionné');
                if (toggle) {
                    toggle.hidden = boxes.length <= 3;
                    toggle.textContent = boxes.length && boxes.every(cb => cb.checked) ? 'Tout décocher' : 'Tout cocher';
                }
            }
            if (save) saveData();
        }

        function drawAutocomplete(results, isGPS = false) {
            const list = document.getElementById('autocompleteList');
            list.innerHTML = '';
            if(results.length === 0) {
                list.innerHTML = '<div class="autocomplete-item">Aucun résultat trouvé</div>';
            } else {
                results.forEach(item => {
                    const div = document.createElement('div');
                    div.className = 'autocomplete-item';
                    const distHtml = item.dist ? `<span class="item-dist">${escapeHtml(String(item.dist))}m</span>` : '';
                    div.innerHTML = `${distHtml}<div class="item-title">${escapeHtml(item.designation || 'Sans nom')} (Code: ${escapeHtml(String(item.code == null ? '' : item.code))})</div><div class="item-sub">${escapeHtml(item.adresse || 'Adresse inconnue')}</div>`;
                    div.onclick = () => populateForm(item);
                    list.appendChild(div);
                });
            }
            list.style.display = 'block';
        }

        function handleSearch() {
            const val = document.getElementById('searchInput').value.toLowerCase();
            if(val.length < 2) { document.getElementById('autocompleteList').style.display = 'none'; return; }
            if(!referentiel || referentiel.length === 0) {
                drawAutocomplete([]);
                document.getElementById('autocompleteList').innerHTML = '<div class="autocomplete-item">Référentiel indisponible. Ouvrez l\'application une fois avec du réseau.</div>';
                document.getElementById('autocompleteList').style.display = 'block';
                return;
            }
            const results = referentiel.filter(item =>
                (item.designation && item.designation.toLowerCase().includes(val)) ||
                (item.code && String(item.code).includes(val)) ||
                (item.adresse && item.adresse.toLowerCase().includes(val))
            ).slice(0, 10);
            drawAutocomplete(results);
        }

        function locateGPS() {
            const btn = document.querySelector('.btn-gps');
            const maxDist = parseInt(document.getElementById('distRange').value);
            const originalText = btn.innerHTML;
            btn.innerHTML = '&#8987; Recherche...';

            if(!navigator.geolocation) { showToast("La géolocalisation n'est pas supportée par votre navigateur.", "error"); btn.innerHTML = originalText; return; }
            if(!referentiel || referentiel.length === 0) {
                showToast("Référentiel indisponible. Ouvrez l'application une fois avec du réseau.", "error");
                btn.innerHTML = originalText;
                return;
            }

            navigator.geolocation.getCurrentPosition(
                (pos) => {
                    const myLat = pos.coords.latitude; const myLon = pos.coords.longitude;
                    let nearby = [];
                    referentiel.forEach(item => {
                        if(item.lat && item.lon) {
                            const d = getDistance(myLat, myLon, parseFloat(item.lat), parseFloat(item.lon));
                            if(d <= maxDist) { item.dist = d; nearby.push(item); }
                        }
                    });
                    nearby.sort((a, b) => a.dist - b.dist);
                    btn.innerHTML = originalText;
                    if(nearby.length === 0) showToast("Aucun établissement trouvé dans un rayon de " + maxDist + "m.", "error");
                    else drawAutocomplete(nearby, true);
                },
                (err) => { showToast("Erreur de géolocalisation : " + err.message, "error"); btn.innerHTML = originalText; },
                { enableHighAccuracy: true, timeout: 10000 }
            );
        }

        document.addEventListener('click', function(e) {
            if (e.target.id !== 'searchInput') document.getElementById('autocompleteList').style.display = 'none';
        });

        // ----------------------------------------------------
        // LOGIQUE MULTI-INSPECTIONS : DB, WIZARD, DASHBOARD
        // ----------------------------------------------------
        // Version 3 : ajout du store "referentielStore" pour le référentiel des sites
        // Version 4 : ajout du store "photoStore" (photos et images de plans, stockées en Blob, une seule fois)
        // Ouverture « auto-réparante » : si la base existe déjà (autre version de l'appli) mais qu'il lui manque un store,
        // on relève la version pour le créer — sinon l'import de plans/photos échoue avec « NotFoundError ».
        const VTB_STORES = ["formData", "referentielStore", "photoStore"];
        function openVtbDb(version) {
            const request = version ? indexedDB.open("VTB_InspectionDB", version) : indexedDB.open("VTB_InspectionDB");
            request.onupgradeneeded = function(e) {
                const d = e.target.result;
                if(!d.objectStoreNames.contains("formData")) d.createObjectStore("formData", { keyPath: "id" });
                if(!d.objectStoreNames.contains("referentielStore")) d.createObjectStore("referentielStore", { keyPath: "id" });
                if(!d.objectStoreNames.contains("photoStore")) {
                    const ps = d.createObjectStore("photoStore", { keyPath: "id" });
                    ps.createIndex("inspectionId", "inspectionId", { unique: false }); // suppression en cascade
                }
            };
            request.onsuccess = function(e) {
                const d = e.target.result;
                const missing = VTB_STORES.filter(n => !d.objectStoreNames.contains(n));
                if (missing.length) { const v = d.version + 1; d.close(); openVtbDb(v); return; }
                db = d;
                db.onversionchange = () => db.close(); // évite de bloquer une mise à jour de schéma dans un autre onglet
                loadReferentielFromDB();
                loadDashboard(); // Charge le tableau de bord par défaut
            };
            request.onerror = function(e) {
                if (request.error && request.error.name === 'VersionError') { e.preventDefault(); openVtbDb(); return; } // base plus récente : on la prend telle quelle
                showToast('Base locale inaccessible (' + ((request.error && request.error.name) || 'erreur') + ').', 'error');
            };
            request.onblocked = function() { showToast('Fermez les autres onglets VTB puis rechargez la page.', 'error'); };
        }
        openVtbDb(4);

        // type : "info" (défaut) ou "error" (fond rouge, affichage plus long)
        let _toastTimer = null;
        // Retours tactiles : ondulation + petite vibration (Android) sur les boutons et onglets
        document.addEventListener('pointerdown', function (e) {
            const b = e.target.closest && e.target.closest('.btn, .step-indicator');
            if (!b) return;
            try { if (navigator.vibrate) navigator.vibrate(8); } catch (err) {}
            if (!b.classList.contains('btn')) return;
            const r = b.getBoundingClientRect();
            b.style.setProperty('--rx', (e.clientX - r.left) + 'px');
            b.style.setProperty('--ry', (e.clientY - r.top) + 'px');
            b.classList.remove('rip'); void b.offsetWidth; b.classList.add('rip');
        }, { passive: true });
        // --- STOCKAGE : diagnostic et nettoyage ---
        function vtbApplyContrast(on) {
            document.documentElement.dataset.contrast = on ? 'high' : '';
            const b = document.getElementById('contrastBtn');
            if (b) { b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.textContent = on ? '◐ Fort contraste : activé' : '◐ Fort contraste (plein soleil)'; }
        }
        function vtbToggleContrast() {
            const on = document.documentElement.dataset.contrast !== 'high';
            try { localStorage.setItem('vtb_contrast', on ? '1' : '0'); } catch (e) { /* stockage indisponible */ }
            vtbApplyContrast(on);
        }
        try { vtbApplyContrast(localStorage.getItem('vtb_contrast') === '1'); } catch (e) { /* ignoré */ }
        const VTB_MO = 1048576;
        const vtbFmt = n => n >= 1073741824 ? (n / 1073741824).toFixed(1).replace('.', ',') + ' Go' : Math.round(n / VTB_MO) + ' Mo';
        function vtbDbErrMsg(err, prefix) {
            if (err && err.name === 'QuotaExceededError') return 'Stockage saturé : ' + prefix.toLowerCase() + '. Libérez de la place (bloc « Stockage » de l\'accueil).';
            return prefix + ' (' + ((err && (err.name || err.message)) || 'erreur inconnue') + ')';
        }
        async function vtbStorageScan() {
            const sizes = {}, newest = {};
            await new Promise(res => {
                try {
                    const rq = db.transaction('photoStore', 'readonly').objectStore('photoStore').openCursor();
                    rq.onsuccess = e => { const c = e.target.result; if (!c) return res(); const v = c.value || {}, k = v.inspectionId == null ? '_' : v.inspectionId; sizes[k] = (sizes[k] || 0) + (v.blob ? v.blob.size : 0); newest[k] = Math.max(newest[k] || 0, v.createdAt || 0); c.continue(); };
                    rq.onerror = () => res();
                } catch (e) { res(); }
            });
            const ids = await new Promise(res => { try { const r = db.transaction('formData', 'readonly').objectStore('formData').getAllKeys(); r.onsuccess = () => res(r.result || []); r.onerror = () => res([]); } catch (e) { res([]); } });
            let total = 0, orphan = 0; const orphanIds = [];
            Object.keys(sizes).forEach(k => { total += sizes[k]; if (k !== '_' && k !== currentInspectionId && !ids.includes(k) && Date.now() - newest[k] > 86400000) { orphan += sizes[k]; orphanIds.push(k); } }); // orphelines = sans visite ET vieilles de plus de 24 h (jamais une visite en cours de création)
            return { total, orphan, orphanIds, visits: ids.length };
        }
        async function vtbRefreshStorage() {
            const box = document.getElementById('storageBox'); if (!box || typeof db === 'undefined' || !db) return;
            const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null;
            const sc = await vtbStorageScan();
            const used = est && est.usage != null ? est.usage : sc.total, quota = est && est.quota ? est.quota : 0, pct = quota ? Math.round(100 * used / quota) : null;
            box.classList.toggle('warn', pct != null && pct >= 80);
            const ss = document.getElementById('settingsSummary'); if (ss) ss.textContent = box.classList.contains('warn') ? 'Réglages ⚠ stockage presque plein' : 'Réglages';
            const prev = box.querySelector('details'), hot = (pct != null && pct >= 60) || sc.orphanIds.length > 0;
            box.innerHTML = '<details' + ((prev ? prev.open : hot) ? ' open' : '') + '><summary>Stockage : ' + vtbFmt(used) + (quota ? ' / ' + vtbFmt(quota) + ' (' + pct + ' %)' : '') + '</summary>'
                + (quota ? '<div class="storage-bar"><i style="width:' + Math.min(100, pct) + '%"></i></div>' : '')
                + '<small>' + vtbCountLabel(sc.visits, 'visite', 'visites') + ' · photos et plans : ' + vtbFmt(sc.total) + '</small>'
                + (pct != null && pct >= 80 ? '<small class="storage-alert">Presque plein : sauvegardez puis supprimez les anciennes visites.</small>' : '')
                + '<div class="storage-actions">'
                + (sc.orphanIds.length ? '<button type="button" class="btn btn-prev" onclick="vtbCleanOrphans()">🧹 Libérer ' + vtbFmt(sc.orphan) + ' (photos orphelines)</button>' : '')
                + '</div></details>';
        }
        async function vtbCleanOrphans() {
            const sc = await vtbStorageScan();
            if (!sc.orphanIds.length) { showToast('Rien à nettoyer.'); return; }
            if (!(await uiConfirm('Supprimer ' + vtbFmt(sc.orphan) + ' de photos qui n\'appartiennent à aucune visite ?', { okLabel: 'Nettoyer', danger: true }))) return;
            await new Promise(res => {
                const tx = db.transaction('photoStore', 'readwrite'), rq = tx.objectStore('photoStore').openCursor();
                rq.onsuccess = e => { const c = e.target.result; if (!c) return; if (sc.orphanIds.includes(c.value.inspectionId)) c.delete(); c.continue(); };
                tx.oncomplete = tx.onerror = tx.onabort = () => res();
            });
            showToast('Espace libéré : ' + vtbFmt(sc.orphan) + '.', 'success'); vtbRefreshStorage();
        }

        // --- ACCESSIBILITÉ : onglets clavier, libellés, repères, annonces, fenêtres modales ---
        function vtbPlainText(node) { const c = node.cloneNode(true); c.querySelectorAll('select, textarea, input, button, script, style').forEach(x => x.remove()); return c.textContent.replace(/\s+/g, ' ').trim(); }
        function vtbLabelFields(root) { // donne un nom accessible à tout champ qui n'en a pas (y compris ceux générés dynamiquement)
            (root || document).querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio]), select, textarea').forEach(el => {
                if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title || (el.labels && el.labels.length)) return;
                let txt = '';
                const td = el.closest('td');
                if (td) {
                    const cells = [...td.parentElement.children], idx = cells.indexOf(td), table = td.closest('table');
                    const head = table && table.tHead && table.tHead.rows[0] && table.tHead.rows[0].cells[idx];
                    txt = [cells[0] !== td ? vtbPlainText(cells[0]) : '', head ? vtbPlainText(head) : ''].filter(Boolean).join(' — ');
                }
                if (!txt) {
                    let c = el.parentElement;
                    for (let i = 0; i < 3 && c && !txt; i++, c = c.parentElement) {
                        const l = c.querySelector(':scope > label, :scope > strong, :scope > .label');
                        if (l && !l.contains(el)) txt = vtbPlainText(l);
                    }
                }
                if (!txt) txt = el.placeholder || el.name || '';
                if (txt) el.setAttribute('aria-label', txt.slice(0, 120));
            });
        }
        const vtbDlg = { el: null, opener: null };
        function vtbFocusables(root) { return [...root.querySelectorAll('button, [href], input, select, textarea, [tabindex="0"]')].filter(x => !x.disabled && x.getClientRects().length); }
        function vtbDialogWatch() { // met le focus dans la fenêtre ouverte et le rend à l'ouverture quand elle se ferme
            const open = [...document.querySelectorAll('[role=dialog]')].filter(d => { const cs = getComputedStyle(d); return cs.display !== 'none' && cs.visibility !== 'hidden' && d.getClientRects().length; }).pop();
            if (open && vtbDlg.el !== open) {
                vtbDlg.opener = document.activeElement; vtbDlg.el = open;
                if (!open.contains(document.activeElement)) { const f = vtbFocusables(open)[0]; if (f) f.focus({ preventScroll: true }); }
            } else if (!open && vtbDlg.el) {
                const o = vtbDlg.opener; vtbDlg.el = null; vtbDlg.opener = null;
                if (o && document.contains(o) && o.focus) o.focus({ preventScroll: true });
            }
        }
        function vtbInitA11y() {
            const set = (el, o) => { if (el) Object.keys(o).forEach(k => el.setAttribute(k, o[k])); };
            set(document.querySelector('.container'), { role: 'main' });
            set(document.getElementById('progressWrapper'), { role: 'navigation', 'aria-label': 'Navigation de la visite' });
            set(document.querySelector('.progress-container'), { role: 'tablist', 'aria-label': 'Étapes de la visite' });
            document.querySelectorAll('.step-indicator').forEach(el => { el.setAttribute('role', 'tab'); el.tabIndex = 0; if (!el.hasAttribute('aria-selected')) el.setAttribute('aria-selected', 'false'); });
            set(document.getElementById('toast'), { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
            set(document.getElementById('nodeModalOverlay'), { role: 'dialog', 'aria-modal': 'true' });
            vtbLabelFields(); vtbDialogWatch();
            let raf = 0;
            new MutationObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { vtbLabelFields(); vtbDialogWatch(); }); })
                .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
            document.addEventListener('keydown', e => {
                const t = e.target;
                if (t && t.classList && t.classList.contains('step-indicator') && e.key !== 'Escape') { // onglets : Entrée/Espace + flèches
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t.click(); }
                    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                        const tabs = [...document.querySelectorAll('.step-indicator')], i = tabs.indexOf(t) + (e.key === 'ArrowRight' ? 1 : -1);
                        if (tabs[i]) { e.preventDefault(); tabs[i].focus(); }
                    }
                    return;
                }
                if (e.key === 'Escape') {
                    const sh = document.getElementById('trkSheet'); if (sh) { sh.remove(); return; }
                    if (!vtbDlg.el) return;
                    const cb = [...vtbDlg.el.querySelectorAll('button')].find(b => /^(fermer|annuler|retour|×|✕|non)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
                    if (cb) { e.preventDefault(); cb.click(); }
                } else if (e.key === 'Tab' && vtbDlg.el) { // piège de focus dans la fenêtre ouverte
                    const f = vtbFocusables(vtbDlg.el); if (!f.length) return;
                    const i = f.indexOf(document.activeElement);
                    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
                    else if (!e.shiftKey && (i === f.length - 1 || i < 0)) { e.preventDefault(); f[0].focus(); }
                }
            });
        }
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', vtbInitA11y); else vtbInitA11y();

        // --- BILAN AUTOMATIQUE (étape 4) : factuel, issu des données saisies ---
        const _gRank = g => (g === 'red' ? 0 : 1);
        function topPriorities(list, n) { // priorités = urgence (délai) d'abord, puis importance, puis gravité ; 3 à 5 au maximum
            return list.slice().sort((a, b) => (delaiRank(a.delai) - delaiRank(b.delai)) || (critRank(a.crit) - critRank(b.crit)) || (_gRank(a.gravity) - _gRank(b.gravity))).slice(0, n);
        }
        function liveIssues() {
            const out = collectAllObservations().map(o => ({ nodeId: o.nodeId, critName: o.critName, gravity: o.gravity, crit: o.crit, delai: o.delai, section: 'Structure', place: o.label.split(' — ')[0], critere: o.label.split(' — ').slice(1).join(' — '), value: o.value }));
            (globalFiches || []).forEach(g => { if (g.gravity === 'red' || g.gravity === 'orange') out.push({ gravity: g.gravity, crit: g.crit || '', delai: g.delai || '', section: 'Fiche globale', place: vtbCountLabel((g.nodes || []).length, 'localisation', 'localisations'), critere: g.objet || g.critName || 'Désordre récurrent', value: g.valeur || '' }); });
            return out;
        }
    const LEVELS = ['etage', 'exterieur', 'cave', 'ae'];
    function collectSurveyNodes() { const out=[]; (function walk(n){(n.children||[]).forEach(c=>{if(LEVELS.includes(c.type))out.push(c);walk(c);});})(structureTree||defaultTree()); return out; }
        function bilanStats() {
            const lv = collectSurveyNodes();
            const r = { total: 0, vus: 0, ras: 0, an: 0, inacc: 0, nobs: 0 };
            lv.forEach(L => (function walk(n) {
                r.total++; const f = ((nodeData[n.id] || {}).fields) || {};
                if (f.visite_inaccessible) { r.inacc++; r.vus++; if (/non observable/i.test(f.visite_inaccessible_motif || '')) r.nobs++; }
                else if (nodeGravity(n)) { r.an++; r.vus++; }
                else if (f.visite_ras) { r.ras++; r.vus++; }
                else if (nodeHasData(n.id)) r.vus++;
                (n.children || []).forEach(c => { if (!LEVELS.includes(c.type)) walk(c); });
            })(L));
            return r;
        }
        function renderBilanAuto() {
            const box = document.getElementById('bilanAuto'); if (!box) return;
            const e = escapeHtml, st = bilanStats(), all = liveIssues();
            const pct = st.total ? Math.round(100 * st.vus / st.total) : 0;
            const sorted = topPriorities(all, all.length);
            const photosOf = i => {
                const cp = i.nodeId && nodeData[i.nodeId] && nodeData[i.nodeId].critPhotos;
                return cp && Array.isArray(cp[i.critName]) ? cp[i.critName].length : 0;
            };
            // Ne lister que les locaux terminaux sans saisie : les parents avec sous-locaux ne sont pas des oublis.
            const notSeen = [], inacc = [];
            collectSurveyNodes().forEach(L => (function walk(n, path) {
                const f = ((nodeData[n.id] || {}).fields) || {}, name = path.concat(n.label).join(' > ');
                if (f.visite_inaccessible) inacc.push(name + ' : ' + (f.visite_inaccessible_motif || 'motif non précisé'));
                else if (!(n.children || []).length && !nodeGravity(n) && !f.visite_ras && !nodeHasData(n.id)) notSeen.push(name);
                (n.children || []).forEach(c => { if (!LEVELS.includes(c.type)) walk(c, path.concat(n.label)); });
            })(L, []));
            const urgent = sorted.filter(i => i.delai === 'conservatoire' || i.delai === 'immediat');
            const travaux = sorted.filter(i => i.delai && !['conservatoire', 'immediat'].includes(i.delai));
            const red = sorted.filter(i => i.gravity === 'red'), orange = sorted.filter(i => i.gravity !== 'red');
            const li = i => '<li><span class="bilan-d">' + e(i.delai ? delaiLabel(i.delai) : 'Délai à préciser') + '</span> <b>' + e(i.place) + '</b> : ' + e(i.critere) + (i.value ? ' (' + e(i.value) + ')' : '') + '</li>';
            const tile = (cls, n, label, items, render) => '<details class="bilan-tile ' + cls + (n ? '' : ' empty') + '"' + (n ? '' : ' aria-disabled="true"') + '><summary><b>' + n + '</b> ' + label + '</summary>'
                + (n ? '<ul class="bilan-list">' + items.map(render || li).join('') + '</ul>' : '') + '</details>';
            const txt = x => '<li>' + e(x) + '</li>';
            // Aide à la clôture : signalement non bloquant, les champs facultatifs ne bloquent pas la visite.
            const warns = [];
            const noDelai = all.filter(i => !i.delai), noCrit = all.filter(i => !i.crit), noPhoto = red.filter(i => i.nodeId && !photosOf(i));
            if (noDelai.length) warns.push(vtbCountLabel(noDelai.length, 'désordre', 'désordres') + ' sans délai d’intervention');
            if (noCrit.length) warns.push(vtbCountLabel(noCrit.length, 'désordre', 'désordres') + ' sans importance précisée');
            if (noPhoto.length) warns.push(vtbCountLabel(noPhoto.length, 'désordre non satisfaisant', 'désordres non satisfaisants') + ' sans photo');
            if (notSeen.length) warns.push(vtbCountLabel(notSeen.length, 'local prévu', 'locaux prévus') + ' sans aucune saisie');
            const nbMark = (plansData || []).reduce((n, p) => n + (p.annotations || []).filter(a => a.type === 'marker').length, 0);
            const nbFg = (globalFiches || []).length;
            const verdict = !all.length ? 'Aucun désordre relevé pour le moment.'
                : vtbCountLabel(red.length, 'non satisfaisant', 'non satisfaisants') + ', ' + vtbCountLabel(orange.length, 'à surveiller', 'à surveiller') + '. ' + (urgent.length ? vtbCountLabel(urgent.length, 'action urgente', 'actions urgentes') + ' à traiter en premier.' : 'Aucune mesure conservatoire ou urgence signalée.');
            box.innerHTML = '<div class="bilan-card"><h3>Synthèse de visite</h3>'
                + '<div class="bilan-head"><span class="bilan-pct">' + pct + ' %</span><span>du parcours réalisé (' + st.vus + ' / ' + st.total + ' éléments)</span></div>'
                + '<p class="bilan-verdict">' + e(verdict) + '</p>'
                + '<div class="bilan-tiles">'
                + tile('ok', st.ras, 'RAS', [], null)
                + tile('crit', red.length, vtbCountLabel(red.length, 'non satisfaisant', 'non satisfaisants'), red)
                + tile('warn', orange.length, 'à surveiller', orange)
                + tile('crit', urgent.length, vtbCountLabel(urgent.length, 'mesure conservatoire / urgence', 'mesures conservatoires / urgences'), urgent)
                + tile('plan', travaux.length, 'travaux à programmer', travaux)
                + tile('na', inacc.length, vtbCountLabel(inacc.length, 'zone non observable / inaccessible', 'zones non observables / inaccessibles'), inacc, txt)
                + tile('na', notSeen.length, vtbCountLabel(notSeen.length, 'local sans saisie', 'locaux sans saisie'), notSeen, txt)
                + '</div>'
                + (warns.length ? '<div class="bilan-todo"><b>Points à vérifier avant clôture</b><ul>' + warns.map(txt).join('') + '</ul><small>Ces points sont des aides au contrôle et ne bloquent pas la clôture.</small></div>' : '<div class="bilan-todo ok"><b>Visite prête à être clôturée.</b><small>Aucun point de contrôle manquant détecté.</small></div>')
                + '<small>' + vtbCountLabel((plansData || []).length, 'plan', 'plans') + ', ' + vtbCountLabel(nbMark, 'marqueur', 'marqueurs') + ', ' + vtbCountLabel(nbFg, 'fiche globale', 'fiches globales') + '.</small></div>';
        }
        // --- BOÎTE À OUTILS (visite guidée) : lampe, jumelles, niveau, boussole, repère rapide ---
        const vtbTools = (() => {
            let stream = null, track = null, torchOn = false, viewerEl = null, panelStop = null;
            const $ = id => document.getElementById(id);
            const cardinals = ['Nord', 'Nord-Est', 'Est', 'Sud-Est', 'Sud', 'Sud-Ouest', 'Ouest', 'Nord-Ouest'];
            const camErr = e => (e && e.name === 'NotAllowedError') ? "Autorisez l'accès à la caméra." : (location.protocol === 'file:' ? "Caméra indisponible hors HTTPS." : 'Caméra indisponible.');
            async function cam() {
                if (stream && stream.active) return;
                stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false });
                track = stream.getVideoTracks()[0];
            }
            function camStop() { if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; track = null; }
            const caps = () => (track && track.getCapabilities) ? track.getCapabilities() : {};
            function chip() {
                let c = $('vtbTorchChip');
                if (torchOn && !c) { c = document.createElement('button'); c.id = 'vtbTorchChip'; c.type = 'button'; c.textContent = '🔦 Éteindre la lampe'; c.onclick = () => setTorch(false); document.body.appendChild(c); }
                else if (!torchOn && c) c.remove();
            }
            function screenLight(on) { // secours (iPhone, appareil sans flash) : écran blanc plein écran
                let l = $('vtbScreenLight');
                if (on && !l) { l = document.createElement('div'); l.id = 'vtbScreenLight'; l.setAttribute('role', 'button'); l.tabIndex = 0; l.textContent = 'Touchez pour éteindre'; l.onclick = () => setTorch(false); document.body.appendChild(l); }
                else if (!on && l) l.remove();
            }
            async function setTorch(on) {
                if (!on) { try { if (track && caps().torch) await track.applyConstraints({ advanced: [{ torch: false }] }); } catch (e) { /* déjà éteinte */ } torchOn = false; screenLight(false); if (!viewerEl) camStop(); chip(); render(); return; }
                try {
                    await cam();
                    if (caps().torch) { await track.applyConstraints({ advanced: [{ torch: true }] }); torchOn = true; chip(); }
                    else { camStop(); torchOn = true; screenLight(true); showToast("Pas de flash sur cet appareil : éclairage par l'écran."); }
                } catch (e) { camStop(); torchOn = true; screenLight(true); showToast(camErr(e) + " Éclairage par l'écran."); }
                render();
            }
            // ---- Jumelles : aperçu caméra + zoom + capture vers l'observation en cours
            async function bino() {
                try { await cam(); } catch (e) { showToast(camErr(e), 'error'); return; }
                close();
                const c = caps().zoom, hw = !!c, zmin = hw ? c.min : 1, zmax = hw ? Math.min(c.max, 10) : 4, step = hw ? (c.step || 0.1) : 0.1;
                viewerEl = document.createElement('div'); viewerEl.id = 'vtbBino'; viewerEl.setAttribute('role', 'dialog'); viewerEl.setAttribute('aria-modal', 'true'); viewerEl.setAttribute('aria-label', 'Jumelles');
                viewerEl.innerHTML = '<div class="vb-stage"><video playsinline muted autoplay></video></div><div class="vb-bar"><button type="button" class="vb-x" aria-label="Fermer">✕ Fermer</button>'
                    + '<label class="vb-zoom">Zoom <input type="range" min="' + zmin + '" max="' + zmax + '" step="' + step + '" value="' + zmin + '" aria-label="Zoom"><b>x1</b></label>'
                    + '<div class="vb-row"><button type="button" class="vb-t">🔦 Lampe</button><button type="button" class="vb-c">📷 Capturer</button></div></div>';
                document.body.appendChild(viewerEl);
                const v = viewerEl.querySelector('video'), rg = viewerEl.querySelector('input'), lab = viewerEl.querySelector('.vb-zoom b'); v.srcObject = stream; v.play().catch(() => {});
                let z = zmin;
                rg.oninput = async () => { z = +rg.value; lab.textContent = 'x' + z.toFixed(1).replace('.0', ''); if (hw) { try { await track.applyConstraints({ advanced: [{ zoom: z }] }); } catch (e) { /* ignoré */ } } else v.style.transform = 'scale(' + z + ')'; };
                viewerEl.querySelector('.vb-x').onclick = closeBino;
                viewerEl.querySelector('.vb-t').onclick = () => setTorch(!torchOn);
                viewerEl.querySelector('.vb-c').onclick = () => {
                    const w = v.videoWidth, h = v.videoHeight; if (!w) return;
                    const k = hw ? 1 : z, cw = w / k, ch = h / k, cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
                    cv.getContext('2d').drawImage(v, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, cw, ch);
                    cv.toBlob(b => { const f = new File([b], 'jumelles_' + Date.now() + '.jpg', { type: 'image/jpeg' }); closeBino(); gv.quickPhoto({ files: [f], value: '' }); }, 'image/jpeg', 0.9);
                };
                viewerEl.querySelector('.vb-x').focus();
            }
            function closeBino() { if (viewerEl) { viewerEl.remove(); viewerEl = null; } if (!torchOn || $('vtbScreenLight')) { if (!torchOn) camStop(); } }
            // ---- Repère rapide sur le plan (position du suivi)
            function pin() {
                if (typeof trk === 'undefined' || trk.phase !== 'on' || !trk.planId) { showToast('Activez le suivi sur le plan (« Me placer ») pour poser un repère.', 'error'); return; }
                const plan = plansData.find(q => q.id === trk.planId); if (!plan) return;
                const num = nextMarkerNum(plan, '#3553CF');
                plan.annotations.push({ id: 'a' + Date.now(), type: 'marker', color: '#2B47D0', x: trk.x, y: trk.y, num, link: '' });
                renumberMarkerGroups(plan);
                logAction('marqueur_plan', null, plan.name + ' — repère rapide ' + num);
                saveDataDebounced(true); trkRedrawSoon(); try { renderAnnotationList(); } catch (e) { /* liste absente */ }
                showToast('Repère n°' + num + ' posé sur le plan.', 'success'); close();
            }
            // ---- Capteurs d'orientation : niveau et boussole
            async function sensors() {
                try { if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) { if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return false; } } catch (e) { return false; }
                return true;
            }
            async function levelView() {
                if (!(await sensors())) { showToast('Capteurs non autorisés.', 'error'); return; }
                let zb = 0, zg = 0, last = { b: 0, g: 0 };
                const box = $('vtPanel'); box.innerHTML = '<p class="vt-hint">Posez le téléphone contre l\'élément (mur, sol). Valeur indicative (± 1°).</p><div class="vt-big" id="vtL1">—</div><div class="vt-sub" id="vtL2"></div><button type="button" class="vt-btn" id="vtZero">Mettre à zéro ici</button>';
                const on = e => {
                    if (e.beta == null) return; last = { b: e.beta, g: e.gamma || 0 };
                    const vertical = Math.abs(e.beta) > 45, a = (vertical ? e.beta - 90 : e.beta) - zb, l = (e.gamma || 0) - zg;
                    const f = x => (Math.abs(x) < 0.05 ? 0 : x).toFixed(1).replace('.', ',') + '°';
                    $('vtL1').textContent = (vertical ? 'Aplomb ' : 'Planéité ') + f(a);
                    $('vtL2').textContent = (vertical ? 'Avant / arrière ' + f(a) + ' · ' : 'Avant / arrière ' + f(a) + ' · ') + 'Gauche / droite ' + f(l) + (Math.abs(a) < 0.5 && Math.abs(l) < 0.5 ? '  ✔ d\'aplomb' : '');
                };
                window.addEventListener('deviceorientation', on);
                $('vtZero').onclick = () => { zb = (Math.abs(last.b) > 45 ? last.b - 90 : last.b); zg = last.g; };
                panelStop = () => window.removeEventListener('deviceorientation', on);
            }
            async function compassView() {
                if (!(await sensors())) { showToast('Capteurs non autorisés.', 'error'); return; }
                const box = $('vtPanel'); box.innerHTML = '<p class="vt-hint">Direction visée avec l\'arrière du téléphone (ex. orientation d\'une façade).</p><div class="vt-big" id="vtC1">—</div><div class="vt-sub" id="vtC2"></div>';
                const on = e => {
                    let h = null;
                    if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
                    else if (e.absolute && e.alpha != null) {
                        const r = Math.PI / 180, x = e.beta * r, y = (e.gamma || 0) * r, z = e.alpha * r;
                        h = Math.atan2(-Math.cos(z) * Math.sin(y) - Math.sin(z) * Math.sin(x) * Math.cos(y), -Math.sin(z) * Math.sin(y) + Math.cos(z) * Math.sin(x) * Math.cos(y)) / r; if (h < 0) h += 360;
                    }
                    if (h == null) return;
                    $('vtC1').textContent = cardinals[Math.round(h / 45) % 8]; $('vtC2').textContent = Math.round(h) + '°';
                };
                window.addEventListener('deviceorientationabsolute', on); window.addEventListener('deviceorientation', on);
                panelStop = () => { window.removeEventListener('deviceorientationabsolute', on); window.removeEventListener('deviceorientation', on); };
            }
            // ---- Feuille « Boîte à outils »
            function render(view) {
                const sh = $('vtbToolsSheet'); if (!sh) return;
                if (panelStop) { panelStop(); panelStop = null; }
                const tile = (k, ic, t, st, on) => '<button type="button" class="vt-tile' + (on ? ' on' : '') + '" data-k="' + k + '"><span class="vt-ic">' + ic + '</span><span>' + t + '</span>' + (st ? '<small>' + st + '</small>' : '') + '</button>';
                if (!view) {
                    sh.querySelector('.vt-body').innerHTML = '<div class="vt-grid">'
                        + tile('torch', '🔦', 'Lampe torche', torchOn ? 'Allumée : toucher pour éteindre' : 'Sous-sols, locaux sombres', torchOn)
                        + tile('bino', '🔭', 'Jumelles', 'Zoom + photo (toitures)')
                        + tile('level', '📐', 'Niveau', 'Aplomb et planéité')
                        + tile('compass', '🧭', 'Boussole', 'Orientation de façade')
                        + tile('pin', '📍', 'Repère rapide', 'Épingle sur le plan, à ma position') + '</div>';
                } else {
                    sh.querySelector('.vt-body').innerHTML = '<button type="button" class="vt-back">← Outils</button><div id="vtPanel"></div>';
                    sh.querySelector('.vt-back').onclick = () => render();
                    (view === 'level' ? levelView : compassView)();
                }
            }
            function open() {
                if ($('vtbToolsSheet')) return;
                const sh = document.createElement('div'); sh.id = 'vtbToolsSheet'; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true'); sh.setAttribute('aria-label', 'Boîte à outils');
                sh.innerHTML = '<div class="vt-box"><div class="vt-head"><h3>🧰 Boîte à outils</h3><button type="button" class="vt-x" aria-label="Fermer">✕ Fermer</button></div><div class="vt-body"></div></div>';
                document.body.appendChild(sh); render();
                sh.addEventListener('click', e => {
                    if (e.target === sh || e.target.closest('.vt-x')) { close(); return; }
                    const t = e.target.closest('.vt-tile'); if (!t) return;
                    ({ torch: () => setTorch(!torchOn), bino, level: () => render('level'), compass: () => render('compass'), pin })[t.dataset.k]();
                });
            }
            function close() { if (panelStop) { panelStop(); panelStop = null; } const sh = $('vtbToolsSheet'); if (sh) sh.remove(); }
            return { open, close };
        })();

        // --- Plan redimensionnable (visite guidée) : glisser la poignée, toucher pour changer de taille ---
        function vtbPlanGripInit() {
            const grip = document.getElementById('gvFootGrip'), foot = document.getElementById('gvFoot'); if (!grip || !foot) return;
            const KEY = 'vtb_plan_h', PRESETS = [0.28, 0.45, 0.62];
            const clamp = f => { const ov = document.getElementById('gvOverlay'), cv = document.getElementById('planCanvas'), H = window.innerHeight, over = (foot.offsetHeight && cv && cv.offsetHeight) ? foot.offsetHeight - cv.offsetHeight : 200, maxPx = Math.min(0.72 * H, (ov ? ov.clientHeight : H) - over - 150); return Math.min(Math.max(f, 0.14), Math.max(0.2, maxPx / H)); };
            let frac = 0.28; try { const v = parseFloat(localStorage.getItem(KEY)); if (v > 0) frac = v; } catch (e) { /* défaut */ }
            let raf = 0;
            const apply = (f, keep) => {
                frac = clamp(f); foot.style.setProperty('--gvPlanH', Math.round(frac * window.innerHeight) + 'px'); grip.setAttribute('aria-valuenow', Math.round(frac * 100)); grip.setAttribute('aria-valuetext', Math.round(frac * 100) + ' % de la hauteur de l\'écran');
                cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (keep) window.__planKeep = Object.assign({}, keep, { t: Date.now() }); try { planResetView(); } catch (e) { /* plan non chargé */ } });
            };
            const save = () => { try { localStorage.setItem(KEY, String(frac.toFixed(3))); } catch (e) { /* non mémorisé */ } };
            foot.style.setProperty('--gvPlanH', Math.round(clamp(frac) * window.innerHeight) + 'px'); grip.setAttribute('aria-valuenow', Math.round(clamp(frac) * 100));
            let d = null;
            grip.addEventListener('pointerdown', e => { d = { y: e.clientY, f: frac, keep: planViewSnapshot(), moved: false }; grip.classList.add('drag'); grip.setPointerCapture(e.pointerId); });
            grip.addEventListener('pointermove', e => {
                if (!d) return; const dy = d.y - e.clientY; if (Math.abs(dy) > 6) d.moved = true;
                if (d.moved) apply(d.f + dy / window.innerHeight, d.keep);
            });
            const end = () => {
                if (!d) return; grip.classList.remove('drag');
                if (!d.moved) { const k = PRESETS.findIndex(x => Math.abs(x - frac) < 0.05); apply(PRESETS[(k + 1) % PRESETS.length], planViewSnapshot()); } // simple toucher : taille suivante
                save(); d = null;
            };
            grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
            grip.addEventListener('keydown', e => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); apply(frac + (e.key === 'ArrowUp' ? 0.04 : -0.04), planViewSnapshot()); save(); }
                else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); const k = PRESETS.findIndex(x => Math.abs(x - frac) < 0.05); apply(PRESETS[(k + 1) % PRESETS.length], planViewSnapshot()); save(); }
            });
            window.addEventListener('resize', () => apply(frac, planViewSnapshot()));
        }
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', vtbPlanGripInit); else vtbPlanGripInit();

        function showToast(msg, type) {
            const toast = document.getElementById("toast");
            toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
            toast.textContent = msg || 'Données sauvegardées !';
            toast.classList.toggle("error", type === "error");
            toast.classList.add("show");
            clearTimeout(_toastTimer);
            _toastTimer = setTimeout(() => toast.classList.remove("show"), type === "error" ? 5000 : 2500);
        }

        function manualSave() { saveData(); showToast(); }

        function syncSelectedEBFromGeneral(fields) {
            if(!structureTree || structureTree.type!=='batiment')return;
            const labels = Array.isArray(fields.element_bati_lib) ? fields.element_bati_lib : (fields.element_bati_lib ? [fields.element_bati_lib] : []);
            let ids=[]; try { ids=JSON.parse(fields.element_bati_id||'[]'); } catch(e) { ids=fields.element_bati_id ? [fields.element_bati_id] : []; }
            if(!Array.isArray(ids)) ids=[ids];
            const ch=structureTree.children||(structureTree.children=[]);
            labels.forEach((raw,i)=>{const label=String(raw||'').trim(), dataId=String(ids[i]||'').trim(); if(!label)return; if(ch.some(n=>n.type==='eb'&&((dataId&&n.dataId===dataId)||(!dataId&&n.label===label))))return; ch.push({id:newNodeId(),type:'eb',label,dataId,collapsed:false,children:[]});});
        }
        function saveData() {
            if(!db || !currentInspectionId) return; // Ne rien sauver si on est sur le dashboard
            const form = document.getElementById("inspectionForm");
            const formData = new FormData(form);
            const dataObj = {};
            for(let [k,v] of formData.entries()) {
                if(v instanceof File) continue;
                if(k === 'element_bati_lib') { (dataObj.element_bati_lib || (dataObj.element_bati_lib=[])).push(v); continue; }
                if(k === 'element_ae_lib') { (dataObj.element_ae_lib || (dataObj.element_ae_lib=[])).push(v); continue; }
                dataObj[k] = v;
            }
            dataObj.element_bati_lib = dataObj.element_bati_lib || [];
            const ebListClone = document.getElementById('f_element_bati_list').cloneNode(true);
            ebListClone.querySelectorAll('input[type="checkbox"]').forEach(cb => { if (cb.checked) cb.setAttribute('checked', ''); else cb.removeAttribute('checked'); });
            dataObj['f_element_bati_innerHTML'] = ebListClone.innerHTML; // reconstitué via restoreEBOptions()
            dataObj.element_ae_lib = dataObj.element_ae_lib || [];
            const aeList = document.getElementById('f_aire_ext_list');
            if (aeList) {
                const aeClone = aeList.cloneNode(true);
                aeClone.querySelectorAll('input[type="checkbox"]').forEach(cb => { if (cb.checked) cb.setAttribute('checked', ''); else cb.removeAttribute('checked'); });
                dataObj['f_aire_ext_innerHTML'] = aeClone.innerHTML;
            }

            // Une nouvelle inspection n'est créée en base qu'à la première vraie saisie
            if (!currentInspectionPersisted && isBlankInspection(dataObj)) { checkFilledSections(); return; }
            currentInspectionPersisted = true;

            // Les images de plans vivent dans photoStore : on ne garde que imageId dans l'objet sauvegardé
            // (un plan sans imageId = ancien format, on conserve son image inline).
            const plansToSave = plansData.map(p => {
                if (!p.imageId) return p;
                const { image, ...rest } = p;
                return rest;
            });

            const tx = db.transaction("formData", "readwrite");
            const store = tx.objectStore("formData");
            store.put({ id: currentInspectionId, fields: dataObj, tree: structureTree, nodeData: nodeData, plans: plansToSave, photoAnnotations: photoAnnotations, journal: journal, globalFiches: globalFiches, timestamp: Date.now() });
            tx.onerror = tx.onabort = () => showToast(vtbDbErrMsg(tx.error, "Échec de la sauvegarde"), "error");
            checkFilledSections();
        }

        // Vrai tant que l'inspection courante existe déjà dans IndexedDB
        let currentInspectionPersisted = false;

        // Inspection "vierge" = rien saisi hormis la date pré-remplie
        function isBlankInspection(fields) {
            const noField = Object.keys(fields).every(k =>
                k === 'date_visite' || k === 'f_element_bati_innerHTML' || k === 'f_aire_ext_innerHTML' || String(fields[k]).trim() === '');
            const noTree = !structureTree || !(structureTree.children || []).length;
            return noField && noTree && Object.keys(nodeData).length === 0 && plansData.length === 0;
        }

        // Debounce : évite de réécrire tout l'objet (photos comprises) à CHAQUE frappe clavier.
        // Les changements "input" (texte) attendent 400ms d'inactivité ; les "change" (radio/select/file) sauvent immédiatement.
        let _saveDebounceTimer = null;
        function saveDataDebounced(immediate = false) {
            clearTimeout(_saveDebounceTimer);
            if (immediate) { saveData(); return; }
            _saveDebounceTimer = setTimeout(saveData, 400);
        }
        document.getElementById("inspectionForm").addEventListener("input", () => saveDataDebounced(false));
        document.getElementById("inspectionForm").addEventListener("change", () => saveDataDebounced(true));

        const modalBodyEl = document.getElementById('modalBody');
        if (modalBodyEl) {
            modalBodyEl.addEventListener('input', updateAccordionCounts);
            modalBodyEl.addEventListener('change', updateAccordionCounts);
            // Journal : chaque saisie d'un critère (réponse, criticité, texte) est horodatée.
            modalBodyEl.addEventListener('change', e => {
                const el = e.target;
                if (!el || !el.name || el.type === 'file' || !currentModalNodeId || el.name.startsWith('na_')) return;
                const node = findNode(currentModalNodeId); if (!node) return;
                const isCr = el.name.endsWith('__crit'), isDl = el.name.endsWith('__delai');
                const base = stripSuffix(el.name);
                const c = templateForType(node.type).criteria.find(x => x.name === base);
                const label = c ? c.critere : base;
                logAction('saisie', currentModalNodeId, (isDl ? 'Délai de « ' + label + ' » : ' + (el.value ? delaiLabel(el.value) : 'effacé') : isCr ? 'Criticité de « ' + label + ' » : ' + (el.value ? critLabel(el.value) : 'effacée') : label + ' : ' + el.value));
            });
        }

        // Critères de l'arborescence (fiche modale d'un nœud) — scindés par nœud
        // Traitement séquentiel : une seule image décodée en mémoire à la fois (mobile).
        // onEach(photoId) est appelé après CHAQUE photo ajoutée (pour rafraîchir l'UI au fur et à mesure).
        async function addCritPhotos(nodeId, critName, files, onEach) {
            for (const file of files) {
                const res = await storePhotoFile(file);
                if (!res) continue;
                if (!nodeData[nodeId]) nodeData[nodeId] = { fields: {}, photos: [] };
                if (!nodeData[nodeId].critPhotos) nodeData[nodeId].critPhotos = {};
                if (!nodeData[nodeId].critPhotos[critName]) nodeData[nodeId].critPhotos[critName] = [];
                nodeData[nodeId].critPhotos[critName].push(res.id);
                logAction('photo', nodeId, 'photo de critère');
                saveDataDebounced(true);
                if (onEach) onEach(res.id);
            }
        }

        async function handleNodeCritPhoto(event) {
            const input = event.target;
            const critName = input.dataset.crit;
            const nodeId = currentModalNodeId;
            if (!critName || !nodeId) return;
            const files = Array.from(input.files);
            input.value = "";
            await addCritPhotos(nodeId, critName, files, () => { updateNodeCritPhotoBadge(critName); renderCritPhotoThumbs(critName); });
        }

        function updateNodeCritPhotoBadge(critName) {
            const nodeId = currentModalNodeId;
            if (!nodeId) return;
            const count = ((nodeData[nodeId] && nodeData[nodeId].critPhotos && nodeData[nodeId].critPhotos[critName]) || []).length;
            const input = document.querySelector(`#modalBody input[data-crit="${critName}"]`);
            if (!input) return;
            const btn = input.previousElementSibling;
            if (!btn || !btn.classList.contains('crit-photo-btn')) return;
            const badge = btn.querySelector('.crit-photo-badge');
            btn.classList.toggle('has-photos', count > 0);
            if (badge) badge.textContent = count;
        }

        // Miniatures des photos d'un critère, affichées directement sous la ligne du formulaire.
        // Clic sur une miniature => visionneuse + annotation (mêmes outils que les photos générales
        // et celles liées aux marqueurs de plan, car même stockage critPhotos).
        function renderCritPhotoThumbs(critName) {
            const nodeId = currentModalNodeId;
            const container = document.getElementById('critPhotoThumbs_' + critName);
            if (!nodeId || !container) return;
            const ids = ((nodeData[nodeId] || {}).critPhotos || {})[critName] || [];
            container.innerHTML = '';
            ids.forEach(photoId => {
                const img = document.createElement('img');
                img.alt = 'Photo'; img.decoding = 'async';
                img.onclick = () => openPhotoAnnotator(photoId, (pid) => {
                    nodeData[nodeId].critPhotos[critName] = nodeData[nodeId].critPhotos[critName].filter(id => id !== pid);
                    saveData();
                    deletePhoto(pid);
                    renderCritPhotoThumbs(critName);
                    updateNodeCritPhotoBadge(critName);
                });
                container.appendChild(img);
                getPhotoURL(photoId).then(url => { if (url) img.src = url; });
            });
        }

        // ----------------------------------------------------
        // ARBORESCENCE DE LA STRUCTURE DU BÂTIMENT (Étape 2)
        // ----------------------------------------------------
        let structureTree = null;
        let nodeData = {}; // { [nodeId]: { fields: {...}, photos: [...], critPhotos: { [critName]: [photoId,...] } } } (ids du photoStore)
        let currentModalNodeId = null;
        // Plans & annotations (Étape 6) — voir bloc dédié plus bas dans le script
        let plansData = [];
        // Annotations dessinées sur des photos, indexées par photoId (jamais sur le blob original) :
        // { [photoId]: [ {id, type:'arrow'|'circle'|'rect'|'pencil', color, width, x1,y1,x2,y2 | points}, ... ] }
        let photoAnnotations = {};
        let journal = [];
        let globalFiches = [];

        // ----------------------------------------------------
        // PHOTO STORE : chaque photo est enregistrée UNE SEULE FOIS (Blob) dans "photoStore".
        // nodeData / plansData ne contiennent que des identifiants : saveData() reste léger.
        // ----------------------------------------------------
        const photoUrlCache = new Map(); // id -> objectURL (affichage des miniatures)

        function newPhotoId() { return 'ph_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

        function putPhoto(id, blob, inspectionId) {
            return new Promise((resolve, reject) => {
                if (!db) { reject(new Error('Base non prête')); return; }
                const tx = db.transaction("photoStore", "readwrite");
                tx.objectStore("photoStore").put({ id, inspectionId, blob, createdAt: Date.now() });
                tx.oncomplete = () => resolve(id);
                tx.onerror = tx.onabort = () => reject(tx.error || new Error('Écriture photo impossible'));
            });
        }

        function getPhotoBlob(id) {
            return new Promise(resolve => {
                try {
                    const req = db.transaction("photoStore", "readonly").objectStore("photoStore").get(id);
                    req.onsuccess = () => resolve(req.result ? req.result.blob : null);
                    req.onerror = () => resolve(null);
                } catch (e) { resolve(null); }
            });
        }

        // URL affichable (<img src>). Une valeur "data:" (ancien format) est renvoyée telle quelle.
        async function getPhotoURL(ref) {
            if (!ref) return '';
            if (String(ref).startsWith('data:')) return ref;
            if (photoUrlCache.has(ref)) return photoUrlCache.get(ref);
            const blob = await getPhotoBlob(ref);
            if (!blob) return '';
            const url = URL.createObjectURL(blob);
            photoUrlCache.set(ref, url);
            return url;
        }

        function blobToDataURL(blob) {
            return new Promise(resolve => {
                const r = new FileReader();
                r.onload = () => resolve(r.result);
                r.onerror = () => resolve(null);
                r.readAsDataURL(blob);
            });
        }

        // data: URL pour les exports Excel / PDF (jsPDF et ExcelJS attendent du base64)
        async function getPhotoDataURL(ref) {
            if (!ref) return null;
            if (String(ref).startsWith('data:')) return ref;
            const blob = await getPhotoBlob(ref);
            return blob ? blobToDataURL(blob) : null;
        }

        function revokePhotoUrl(id) {
            if (photoUrlCache.has(id)) { URL.revokeObjectURL(photoUrlCache.get(id)); photoUrlCache.delete(id); }
        }

        function clearPhotoCache() {
            photoUrlCache.forEach(url => URL.revokeObjectURL(url));
            photoUrlCache.clear();
        }

        function deletePhotos(ids) {
            ids = (ids || []).filter(id => id && !String(id).startsWith('data:'));
            ids.forEach(id => { delete photoAnnotations[id]; });
            if (!ids.length || !db) return Promise.resolve();
            ids.forEach(revokePhotoUrl);
            return new Promise(resolve => {
                const tx = db.transaction("photoStore", "readwrite");
                const st = tx.objectStore("photoStore");
                ids.forEach(id => st.delete(id));
                tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
            });
        }
        function deletePhoto(id) { return deletePhotos([id]); }

        // Supprime toutes les photos d'une inspection (index "inspectionId")
        function deletePhotosByInspection(inspectionId) {
            return new Promise(resolve => {
                if (!db) { resolve(); return; }
                const tx = db.transaction("photoStore", "readwrite");
                const st = tx.objectStore("photoStore");
                const cur = st.index("inspectionId").openKeyCursor(IDBKeyRange.only(inspectionId));
                cur.onsuccess = () => {
                    const c = cur.result;
                    if (!c) return;
                    revokePhotoUrl(c.primaryKey);
                    st.delete(c.primaryKey);
                    c.continue();
                };
                tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
            });
        }

        // Tous les ids de photos référencés par un nodeData[nodeId]
        function photoIdsOfNodeData(nd) {
            if (!nd) return [];
            const ids = (nd.photos || []).slice();
            Object.values(nd.critPhotos || {}).forEach(arr => ids.push(...arr));
            return ids;
        }

        // Compresse + enregistre une photo. Retourne { id, blob } ou null (erreur signalée par toast).
        async function storePhotoFile(file, maxDim, quality) {
            const inspId = currentInspectionId;
            if (!inspId) return null;
            const blob = await compressImage(file, maxDim, quality, true);
            if (!blob) { showToast("Image illisible.", "error"); return null; }
            const id = newPhotoId();
            try {
                await putPhoto(id, blob, inspId);
            } catch (err) {
                console.error(err);
                showToast(vtbDbErrMsg(err, "Photo non enregistrée"), "error");
                return null;
            }
            // L'agent a quitté l'inspection pendant la compression : on n'orpheline pas la photo
            if (currentInspectionId !== inspId) { deletePhoto(id); return null; }
            return { id, blob };
        }

        // ----------------------------------------------------
        // COMPRESSION IMAGE — fonction centrale utilisée par TOUS les points de capture photo
        // (zones, critères, nœuds, plans). Une photo de smartphone pèse 3-8 Mo brute : sans
        // redimensionnement/compression, IndexedDB sature après 10-15 photos sur mobile.
        // On redescend à ~1600px de large max et qualité JPEG 0.72 (~150-400 Ko/photo).
        // ----------------------------------------------------
        function compressImage(file, maxDim = 1600, quality = 0.72, asBlob = false) {
            return new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = (e) => {
                    const img = new Image();
                    img.onload = () => {
                        let { width, height } = img;
                        if (width > maxDim || height > maxDim) {
                            const scale = maxDim / Math.max(width, height);
                            width = Math.round(width * scale);
                            height = Math.round(height * scale);
                        }
                        const canvas = document.createElement('canvas');
                        canvas.width = width; canvas.height = height;
                        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
                        if (asBlob) {
                            canvas.toBlob(b => { canvas.width = canvas.height = 0; resolve(b); }, 'image/jpeg', quality);
                        } else {
                            const out = canvas.toDataURL('image/jpeg', quality);
                            canvas.width = canvas.height = 0; // libère la mémoire (iOS Safari)
                            resolve(out);
                        }
                    };
                    img.onerror = () => resolve(null);
                    img.src = e.target.result;
                };
                reader.onerror = () => resolve(null);
                reader.readAsDataURL(file);
            });
        }

        function defaultTree() {
            return { id: 'root', type: 'batiment', label: 'Élément', collapsed: false, children: [] };
        }

        const TYPE_ICONS = { batiment: '🏢', eb: '🏛️', ae: '🌿', etage: '🏬', exterieur: '🌳', cave: '⬇️', zone: '🚪', escalier: '🪜' };
        const TYPE_LABELS = { batiment: 'Élément', eb: 'Élément bâti', ae: 'Aire extérieure', etage: 'Étage', exterieur: 'Scène extérieure', cave: 'Sous-sol', zone: 'Local / Zone', escalier: 'Circulation verticale' };

        // Barème d'appréciation commun (Guide métier VTB, section 2.2) : sélection unique parmi 4 états
        const ETATS_VTB = ["Satisfaisant", "À surveiller", "Non satisfaisant", "Non observable"];
        const ETAT_GRAVITY = { "Satisfaisant": "green", "À surveiller": "orange", "Non satisfaisant": "red", "Non observable": "grey" };

        // Chaque critère : { cat, critere, name, options } — options absent = champ texte libre
        const CRIT_EXTERIEUR = [
            {cat:"Espaces extérieurs et accès", critere:"Espaces extérieurs et accès", name:"etat_12", options:ETATS_VTB},
            {cat:"", critere:"Accès piétons et/ou véhicules", name:"etat_13", options:ETATS_VTB},
            {cat:"", critere:"Sécurisation des portails, portillons et/ou grille montés sur pivots", name:"etat_14", options:["Oui","Non"],positive:true},
            {cat:"Façades", critere:"Etat des murs extérieurs", name:"etat_15", options:ETATS_VTB},
            {cat:"", critere:"Risques de chute de matériaux", name:"etat_16", options:["Oui","Non"]},
            {cat:"", critere:"Eclatements en bordure de corniche (pierre ou béton)", name:"etat_17", options:["Oui","Non"]},
            {cat:"", critere:"Eléments ou objets tombés dans les espaces extérieurs (cours, passages, …)", name:"etat_18", options:["Oui","Non"]},
            {cat:"", critere:"Décollement du revêtement de façade", name:"etat_19", options:["Oui","Non"]},
            {cat:"", critere:"Apparition ou évolution de fissures", name:"etat_20", options:["Oui","Non"]},
            {cat:"", critere:"Ferraillages apparents", name:"etat_21", options:["Oui","Non"]},
            {cat:"", critere:"Traces d'infiltration", name:"etat_22", options:["Oui","Non"]},
            {cat:"", critere:"Canalisations extérieures", name:"etat_23", options:["Bouchées","Débordantes","Fissurées","Déboitées","Présentant des corrosions"]},
            {cat:"", critere:"Trous sur la façade", name:"etat_24", options:["Oui","Non"]},
            {cat:"Toitures", critere:"Etat des couvertures", name:"etat_25", options:ETATS_VTB},
            {cat:"", critere:"Etat des gouttières et évacuations", name:"etat_26", options:ETATS_VTB},
            {cat:"", critere:"Stagnation d'eau", name:"etat_27", options:["Oui","Non"]},
            {cat:"", critere:"Fuite ou débordement au niveau des gouttières et/ou descentes", name:"etat_28", options:["Oui","Non"]},
            {cat:"", critere:"Trou ou manque de revêtement", name:"etat_29", options:["Oui","Non"]},
            {cat:"", critere:"Elément détaché ou mal fixé (tuiles, bande de rives, zinc…)", name:"etat_30", options:["Oui","Non"]},
            {cat:"", critere:"Fissure ou dégradation (souche de cheminée, etc.)", name:"etat_31", options:["Oui","Non"]}
        ];
        const CRIT_CAVE = [
            {cat:"Accès", critere:"Sécurité des accès (verrous, éclairage, vacuité)", name:"etat_35", options:ETATS_VTB},
            {cat:"Etat sanitaire", critere:"Humidité, moisissures, propreté", name:"etat_36", options:ETATS_VTB},
            {cat:"", critere:"Ventilation adéquate", name:"etat_37", options:["Oui","Non"],positive:true},
            {cat:"Structure", critere:"Etat des murs et planchers", name:"etat_38", options:ETATS_VTB},
            {cat:"", critere:"Signes d'infiltration d'eau", name:"etat_39", options:["Oui","Non"]},
            {cat:"Portance des sols", critere:"Déformations", name:"etat_40", options:["Gonflement","Affaissement","Fissuration"]},
            {cat:"", critere:"Effritement", name:"etat_41", options:["Oui","Non"]},
            {cat:"", critere:"Présence d'eau stagnante importante", name:"etat_42", options:["Oui","Non"]},
            {cat:"", critere:"Absence ou détérioration d'élément de sécurité", name:"etat_43", options:["Nez de marche","Bande de vigilance","Barre de seuil"]}
        ];
        // Cage d'escalier / circulation verticale (Annexe du guide VTB, §22 : escaliers, paliers, rampes et garde-corps intérieurs)
        const CRIT_ESCALIER = [
            {cat:"Cage d'escalier", critere:"État des marches, contremarches et nez de marche", name:"etat_esc1", options:ETATS_VTB},
            {cat:"", critere:"État des murs d'échiffre, limons, paillasses et volées", name:"etat_esc2", options:ETATS_VTB},
            {cat:"", critere:"État des paliers", name:"etat_esc3", options:ETATS_VTB},
            {cat:"", critere:"État des rampes, mains courantes et garde-corps", name:"etat_esc4", options:ETATS_VTB},
            {cat:"", critere:"Marche cassée, dégradée ou irrégulière", name:"etat_esc5", options:["Oui","Non"]},
            {cat:"", critere:"Surface glissante", name:"etat_esc6", options:["Oui","Non"]},
            {cat:"", critere:"Garde-corps ou main courante instable, fixation défaillante", name:"etat_esc7", options:["Oui","Non"]},
            {cat:"", critere:"Élément manquant, obstacle ou élément saillant", name:"etat_esc8", options:["Oui","Non"]},
            {cat:"", critere:"Corrosion ou déformation", name:"etat_esc9", options:["Oui","Non"]},
            {cat:"", critere:"Risque apparent de chute", name:"etat_esc10", options:["Oui","Non"]},
            {cat:"", critere:"Éclairage apparent défaillant", name:"etat_esc11", options:["Oui","Non"]}
        ];

        const CRIT_ZONE = [
            {cat:"Plafond et faux plafonds", critere:"Signes de déformation ou de risque de chute", name:"etat_63a", options:["Oui","Non"]},
            {cat:"", critere:"Tâches d'humidité, de moisissure, d'infiltration", name:"etat_63b", options:["Oui","Non"]},
            {cat:"", critere:"Défaut de planéité du plafond", name:"etat_63c", options:["Oui","Non"]},
            {cat:"", critere:"Fissures, trous…", name:"etat_63d", options:["Oui","Non"]},
            {cat:"", critere:"Eléments manquants : dalles, rails, luminaire…", name:"etat_63e", options:["Oui","Non"]},
            {cat:"Vitrage et fenêtres", critere:"Etat des menuiseries", name:"etat_64", options:ETATS_VTB},
            {cat:"", critere:"Etat des vitrages", name:"etat_65", options:ETATS_VTB},
            {cat:"", critere:"Vitrages fêlés, cassés y compris les châssis", name:"etat_66", options:["Oui","Non"]},
            {cat:"", critere:"Fermeture et verrouillage fonctionnels", name:"etat_67", options:ETATS_VTB},
            {cat:"", critere:"Présence de limiteurs d'ouverture", name:"etat_68", options:["Oui","Non","Lacunaire","Pas nécessaire"],positive:true},
            {cat:"", critere:"Joints d'étanchéité manquants ou endommagés", name:"etat_69", options:["Oui","Non"]},
            {cat:"", critere:"Stores détériorés ou coincés", name:"etat_70", options:["Oui","Non"]},
            {cat:"", critere:"Bâtis détériorés, à l'intérieur ou extérieur", name:"etat_71", options:["Oui","Non"]},
            {cat:"Portes", critere:"Ouverture/Fermeture", name:"etat_72", options:ETATS_VTB},
            {cat:"", critere:"Frottement important", name:"etat_73", options:["Oui","Non"]},
            {cat:"", critere:"Elément de porte détachée ou mal fixé", name:"etat_74", options:["Charnière","Poignée","Ferme-porte"]},
            {cat:"", critere:"Absence / mauvais fonctionnement d'un organe de porte", name:"etat_75", options:["Oui","Non"]},
            {cat:"", critere:"Fêlure sur vitrage", name:"etat_76", options:["Oui","Non"]},
            {cat:"Portes montées sur pivots", critere:"Intégrité technique de l'installation", name:"etat_77", options:ETATS_VTB},
            {cat:"", critere:"Type de sécurisation en place", name:"etat_78", options:["Câble","Chaîne","Non sécurisé"]},
            {cat:"Anti-pince-doigts", critere:"Décollement des anti-pinces doigts", name:"etat_79", options:["Oui","Non"]},
            {cat:"", critere:"Déchirure ou délitement", name:"etat_80", options:["Oui","Non"]},
            {cat:"", critere:"Manque ou disparition d'anti-pinces doigts", name:"etat_81", options:["Oui","Non"]}
        ];

        const CRIT_STRUCTURE = [
            {cat:"Murs et refends", critere:"Fissures", name:"etat_47", options:["Oui","Non"]},
            {cat:"", critere:"Ruptures", name:"etat_48", options:["Oui","Non"]},
            {cat:"", critere:"Déversements", name:"etat_49", options:["Oui","Non"]},
            {cat:"Poteaux et poutres", critere:"Fléchissements", name:"etat_50", options:["Oui","Non"]},
            {cat:"", critere:"Flambements", name:"etat_51", options:["Oui","Non"]},
            {cat:"", critere:"Ruptures", name:"etat_52", options:["Oui","Non"]},
            {cat:"Maçonneries et linteaux", critere:"Fissures", name:"etat_53", options:["Oui","Non"]},
            {cat:"", critere:"Effritements", name:"etat_54", options:["Oui","Non"]},
            {cat:"", critere:"Déversements", name:"etat_55", options:["Oui","Non"]},
            {cat:"Charpente", critere:"Déformations", name:"etat_56", options:["Oui","Non"]},
            {cat:"", critere:"Flambements", name:"etat_57", options:["Oui","Non"]},
            {cat:"", critere:"Ruptures", name:"etat_58", options:["Oui","Non"]},
            {cat:"", critere:"Trace de xylophages", name:"etat_59", options:["Oui","Non"]}
        ];
        const CRIT_EQUIPEMENT = [
            {cat:"Baies informatiques", critere:"Signe de risque de chute", name:"etat_85", options:["Oui","Non"]},
            {cat:"", critere:"Déboitement des coffrets", name:"etat_86", options:["Oui","Non"]},
            {cat:"Canalisation d'eau chaude et chauffage", critere:"Signe de fuite ou corrosion", name:"etat_87", options:["Oui","Non"]},
            {cat:"", critere:"Bruits importants dans les tuyauteries", name:"etat_88", options:["Oui","Non"]}
        ];

        // Chaque nœud (hors racine "Bâtiment") reçoit, en plus de sa fiche spécifique au lieu,
        // les critères communs "Désordres structurels" et "Équipements techniques" : un désordre
        // structurel ou un équipement peut se trouver dans n'importe quel local, extérieur ou cave.
        const TEMPLATES = {
            exterieur: { title: "Extérieurs, façades et toitures", criteria: CRIT_EXTERIEUR.concat(CRIT_STRUCTURE, CRIT_EQUIPEMENT) },
            cave: { title: "Sous-sols", criteria: CRIT_CAVE.concat(CRIT_STRUCTURE, CRIT_EQUIPEMENT) },
            zone: { title: "Local / Étage", criteria: CRIT_ZONE.concat(CRIT_STRUCTURE, CRIT_EQUIPEMENT) },
            escalier: { title: "Cage d'escalier", criteria: CRIT_ESCALIER.concat(CRIT_STRUCTURE, CRIT_EQUIPEMENT) }
        };

        // Ordre imposé des réponses binaires : "Oui" toujours avant "Non"
        [CRIT_EXTERIEUR, CRIT_CAVE, CRIT_ZONE, CRIT_ESCALIER, CRIT_STRUCTURE, CRIT_EQUIPEMENT].forEach(list => list.forEach(c => {
            if (!c.options) return;
            const iOui = c.options.indexOf('Oui'), iNon = c.options.indexOf('Non');
            if (iOui > -1 && iNon > -1 && iNon < iOui) { c.options[iNon] = 'Oui'; c.options[iOui] = 'Non'; }
        }));

        function templateForType(type) {
            if (type === 'exterieur') return TEMPLATES.exterieur;
            if (type === 'cave') return TEMPLATES.cave;
            if (type === 'escalier') return TEMPLATES.escalier;
            return TEMPLATES.zone; // etage, zone (local/pièce/autre)
        }

        // Catégories pas forcément présentes dans tous les lieux : un toggle Oui/Non permet de les
        // marquer "Non applicable" pour ne pas laisser un badge "0/x" trompeur sur un critère qui
        // n'existe pas dans la pièce (ex: pas de poteau/poutre dans un simple bureau).
        const OPTIONAL_CATEGORIES = ["Poteaux et poutres", "Portes montées sur pivots", "Anti-pince-doigts", "Baies informatiques"];
        function catSlug(cat) {
            return 'na_' + cat.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        }

        function groupCriteria(criteria) {
            const groups = [];
            let current = null;
            criteria.forEach(c => {
                if (c.cat && c.cat.trim() !== '') {
                    current = { cat: c.cat, items: [c] };
                    groups.push(current);
                } else {
                    if (!current) { current = { cat: 'Autres critères', items: [] }; groups.push(current); }
                    current.items.push(c);
                }
            });
            return groups;
        }

        // ============================================================
        // CRITICITÉ DES DÉSORDRES (choisie par le visiteur) + JOURNAL HORODATÉ
        // ============================================================
        const CRITICITES = [
            { k: 'critique', l: 'Critique' }, { k: 'important', l: 'Important' },
            { k: 'moyen', l: 'Moyen' }, { k: 'peu', l: 'Peu important' }
        ];
        const CRIT_RANK = { critique: 0, important: 1, moyen: 2, peu: 3 };
        const critRank = k => (k in CRIT_RANK ? CRIT_RANK[k] : 4); // non précisée = en dernier
        const critLabel = k => { const x = CRITICITES.find(c => c.k === k); return x ? x.l : 'Non précisée'; };
        const critKey = name => name + '__crit';
        // Délai d'intervention : second axe de priorisation, indépendant de la criticité (référentiel modifiable ici).
        const DELAIS = [
            { k: 'conservatoire', l: 'Mesure conservatoire' }, { k: 'immediat', l: 'Urgence : immédiat' },
            { k: '1mois', l: 'Court terme : < 1 mois' }, { k: '6mois', l: 'Court terme : < 6 mois' },
            { k: 'moyen', l: 'Moyen terme : N+1 / N+2' }, { k: 'long', l: 'Long terme : N+3 à N+10' }
        ];
        const DELAIS_ALL = DELAIS.concat([{ k: 'planifie', l: 'Planifié' }]); // « planifie » : anciennes visites
        const DELAI_RANK = { conservatoire: 0, immediat: 1, '1mois': 2, '6mois': 3, moyen: 4, planifie: 4, long: 5 };
        const delaiRank = k => (k in DELAI_RANK ? DELAI_RANK[k] : 4);
        const delaiLabel = k => { const x = DELAIS_ALL.find(d => d.k === k); return x ? x.l : '—'; };
        const stripSuffix = n => n.replace(/__(crit|delai)$/, '');
        const isDisorder = (c, v) => !!v && (c.options ? ['red', 'orange'].includes(gravityOf(c, v)) : true);

        const ACTION_LABELS = {
            passage_niveau: 'Passage dans un niveau / zone', passage_local: 'Passage dans un local',
            ouverture_fiche: 'Ouverture de la fiche', enregistrement_fiche: 'Fiche enregistrée',
            ras: 'Local marqué RAS', inaccessible: 'Local inaccessible / non visité',
            anomalie: 'Anomalie saisie', photo: 'Photo ajoutée', annulation: 'Action annulée',
            saisie: "Saisie d'un critère", ajout_element: 'Élément ajouté', renommage: 'Élément renommé',
            duplication: 'Élément dupliqué', suppression: 'Élément supprimé', marqueur_plan: 'Marqueur posé sur un plan',
            import_plan: 'Plan importé', annotation_photo: 'Photo annotée', creation_inspection: "Création de la visite",
            ouverture_inspection: "Ouverture de la visite", export_pdf: 'Export PDF', export_excel: 'Export Excel',
            preconisations: 'Préconisations de visite modifiées', fiche_globale: 'Fiche globale créée', fiche_globale_modif: 'Fiche globale modifiée',
            suppression_fiche_globale: 'Fiche globale supprimée'
        };
        // --- Lien entre désordres (ex. pavés manquants -> infiltrations d'eau) ---
        // Stocké dans fields[<critère>__lien] = JSON {n: idLocal cible, f: nom du critère cible, r: 'cause'|'consequence'|'lie'}
        const LIEN_REL = { cause: 'Cause probable', consequence: 'A pour conséquence', lie: 'Lié à' };
        const LIEN_REL_INV = { cause: 'Cause probable de', consequence: 'Conséquence de', lie: 'Lié à' };
        const lienKey = name => name + '__lien';
        function lienParse(v) { try { const o = JSON.parse(v); return o && o.n && o.f ? o : null; } catch (e) { return null; } }
        function critereLabel(name) { const x = allCriteriaList().find(y => y.c.name === name); return x ? x.c.critere : name; }
        function lienTarget(o) { // texte de la cible ; null si ce désordre n'existe plus
            const f = ((nodeData[o.n] || {}).fields) || {};
            const v = String(f[o.f] == null ? '' : f[o.f]).trim();
            if (!findNode(o.n) || !v) return null;
            return nodePathLabel(o.n) + ' > ' + critereLabel(o.f) + ' (' + v + ')';
        }
        function lienTexts(nodeId, critName) { // liens sortants + entrants d'un désordre, en texte lisible
            const out = [];
            const own = lienParse((((nodeData[nodeId] || {}).fields) || {})[lienKey(critName)]);
            if (own) { const t = lienTarget(own); if (t) out.push(LIEN_REL[own.r] + ' : ' + t); }
            Object.keys(nodeData).forEach(id => {
                const f = ((nodeData[id] || {}).fields) || {};
                Object.keys(f).forEach(k => {
                    if (!k.endsWith('__lien')) return;
                    const o = lienParse(f[k]);
                    if (!o || o.n !== nodeId || o.f !== critName) return;
                    const name = k.slice(0, -6), v = String(f[name] == null ? '' : f[name]).trim();
                    if (!v || !findNode(id)) return;
                    out.push(LIEN_REL_INV[o.r] + ' : ' + nodePathLabel(id) + ' > ' + critereLabel(name) + ' (' + v + ')');
                });
            });
            return out;
        }
        function nodePathLabel(id) {
            let out = '';
            (function walk(n, path) {
                if (out) return;
                if (n.id === id) { out = path.join(' > ') || n.label || ''; return; }
                (n.children || []).forEach(ch => walk(ch, n.type === 'batiment' ? [ch.label] : path.concat(ch.label)));
            })(structureTree, []);
            return out;
        }
        // Journal horodaté : une entrée par action utilisateur (passage dans un local / façade, RAS,
        // anomalie, photo...). Stocké dans l'inspection, exporté en JSON et dans l'Excel.
        function logAction(type, nodeId, detail) {
            try {
                journal.push({ ts: new Date().toISOString(), type, nodeId: nodeId || null, label: nodeId ? nodePathLabel(nodeId) : '', detail: detail || '' });
                if (journal.length > 5000) journal.splice(0, journal.length - 5000);
            } catch (e) { /* le journal ne doit jamais bloquer la saisie */ }
        }
        // Affiche le sélecteur de criticité uniquement sur les critères en désordre (rouge / orange).
        function refreshCritSelects() {
            const body = document.getElementById('modalBody');
            if (!body || !currentModalNodeId) return;
            const node = findNode(currentModalNodeId); if (!node) return;
            const crits = templateForType(node.type).criteria;
            body.querySelectorAll('.crit-sel').forEach(sel => {
                const name = stripSuffix(sel.name);
                const c = crits.find(x => x.name === name); if (!c) return;
                const radio = body.querySelector('input[type="radio"][name="' + name + '"]:checked');
                const text = body.querySelector('input[type="text"][name="' + name + '"]');
                const v = radio ? radio.value : (text ? text.value.trim() : '');
                const d = isDisorder(c, v);
                sel.style.display = d ? '' : 'none';
                if (!d) sel.value = '';
            });
        }


        // ============================================================
        // PRÉCONISATIONS DE VISITE (échelle, nacelle, EPI...)
        // ============================================================
        const PREP_ITEMS = [{k: 'echelle', l: 'Échelle', g: 'Accès en hauteur'}, {k: 'nacelle', l: 'Nacelle / moyen d’accès spécifique', g: 'Accès en hauteur'}, {k: 'acces_toiture', l: 'Accès toiture (clé, trappe, ligne de vie)', g: 'Accès en hauteur'}, {k: 'lampe', l: 'Lampe torche', g: 'Éclairage'}, {k: 'lampe_frontale', l: 'Lampe frontale', g: 'Éclairage'}, {k: 'casque', l: 'Casque', g: 'Sécurité (EPI)'}, {k: 'chaussures', l: 'Chaussures de sécurité', g: 'Sécurité (EPI)'}, {k: 'gants', l: 'Gants', g: 'Sécurité (EPI)'}, {k: 'jumelles', l: 'Jumelles', g: 'Observation et relevé'}, {k: 'humidimetre', l: 'Humidimètre', g: 'Observation et relevé'}, {k: 'appareil_photo', l: 'Tablette / appareil photo chargés', g: 'Observation et relevé'}, {k: 'metre', l: 'Mètre, réglet (mesure des fissures)', g: 'Observation et relevé'}];
        const gfEsc = t => escapeHtml(String(t == null ? '' : t));
        const gfAttr = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        function prepSuggestions() {
            const types = new Set();
            (function walk(n) { types.add(n.type); (n.children || []).forEach(walk); })(structureTree || { type: 'batiment', children: [] });
            const sug = new Set(['appareil_photo', 'lampe']);
            if (types.has('exterieur')) ['echelle', 'nacelle', 'acces_toiture', 'jumelles'].forEach(k => sug.add(k));
            if (types.has('cave')) ['lampe_frontale', 'casque', 'chaussures'].forEach(k => sug.add(k));
            return PREP_ITEMS.filter(i => sug.has(i.k)).map(i => i.k);
        }
        function prepSummary() {
            const list = PREP_ITEMS.filter(i => { const el = document.querySelector('#prepCard input[name="prep_' + i.k + '"]'); return el && el.checked; }).map(i => i.l);
            const a = document.querySelector('#prepCard [name="prep_autre"]');
            if (a && a.value.trim()) list.push(a.value.trim());
            return list.join(', ');
        }
        function updatePrepHint() {
            const el = document.getElementById('prepHint'); if (!el) return;
            const lab = PREP_ITEMS.filter(i => prepSuggestions().includes(i.k)).map(i => i.l).join(', ');
            el.innerHTML = 'Suggéré d’après la structure du bâtiment : <b>' + gfEsc(lab) + '</b> <button type="button" class="gv-link" onclick="applyPrepSuggestions()">Appliquer</button>';
        }
        function applyPrepSuggestions() {
            prepSuggestions().forEach(k => { const el = document.querySelector('#prepCard input[name="prep_' + k + '"]'); if (el) el.checked = true; });
            logAction('preconisations', null, prepSummary()); saveDataDebounced(true);
        }

        // ============================================================
        // FICHES GLOBALES (désordre récurrent) / SPÉCIFIQUES (un seul objet)
        // Fiche spécifique = désordre saisi dans la fiche d'un local (un seul objet).
        // Fiche globale = un même désordre qui se répète sur plusieurs éléments : saisi une seule fois.
        // ============================================================
        let gfDraft = null;

        // ---- Références et liens fiche globale <-> éléments de l'arborescence ----
        function fgEnsureNums() { // numéro stable FG-01, FG-02… (les anciennes fiches en reçoivent un)
            let max = globalFiches.reduce((m, g) => Math.max(m, Number(g.num) || 0), 0);
            globalFiches.forEach(g => { if (!Number(g.num)) g.num = ++max; });
        }
        const fgRef = g => 'FG-' + String(Number(g.num) || 0).padStart(2, '0');
        const nodeGlobals = id => globalFiches.filter(g => (g.nodes || []).includes(id));
        function nodeGlobalGravity(id) {
            let w = null; nodeGlobals(id).forEach(g => { if ((GRANK[g.gravity] || 0) > (GRANK[w] || 0)) w = g.gravity; }); return w;
        }
        // Gravité réelle d'un élément = la pire entre ses propres constats et celles des fiches globales qui le concernent
        function nodeGravity(node) {
            const a = nodeOwnGravity(node), b = nodeGlobalGravity(node.id);
            return (GRANK[b] || 0) > (GRANK[a] || 0) ? b : a;
        }
        function critAppliesToNode(critName, nodeId) {
            const n = findNode(nodeId); if (!n || n.type === 'batiment') return false;
            return templateForType(n.type).criteria.some(c => c.name === critName);
        }
        function nodeGlobalBannerHTML(id) {
            const gs = nodeGlobals(id); if (!gs.length) return '';
            return '<div class="nm-fg"><b>&#128257; Concerné par ' + vtbCountLabel(gs.length, 'fiche globale', 'fiches globales') + '</b>'
                + gs.map(g => '<div class="nm-fg-row"><span>' + gfEsc(fgRef(g)) + ' · ' + gfEsc(g.critere) + ' : <b>' + gfEsc(g.valeur) + '</b> <span class="gf-badge gf-badge-' + gfAttr(g.crit) + '">' + gfEsc(critLabel(g.crit)) + '</span></span>'
                    + '<button type="button" class="gv-link" onclick="nodeEditGlobal(\'' + g.id + '\')">Voir / modifier</button></div>').join('')
                + '<small>Ces constats s’appliquent à ce local sans ressaisie : ils figurent dans la structure, la synthèse et les exports.</small></div>';
        }
        function nodeEditGlobal(gid) { closeNodeModal(true); openGlobalFiche(gid); }

        // Mise en évidence d'une fiche dans l'arborescence
        let treeFocusFiche = '', glScroll = false, _hlSet = null, _hlAnc = new Set();
        function allCriteriaList() {
            const seen = new Set(), out = [];
            Object.values(TEMPLATES).forEach(t => groupCriteria(t.criteria).forEach(g => g.items.forEach(c => {
                if (seen.has(c.name)) return; seen.add(c.name); out.push({ c, cat: g.cat });
            })));
            return out;
        }
        function allNodesList() {
            const out = [];
            (function walk(n, path) { (n.children || []).forEach(ch => { const p = path.concat(ch.label); out.push({ id: ch.id, label: p.join(' > ') }); walk(ch, p); }); })(structureTree || { children: [] }, []);
            return out;
        }
        function openGlobalFiche(arg) {
            if (!currentInspectionId || !structureTree) { showToast('Ouvrez ou créez une visite.', 'error'); return; }
            const ex = typeof arg === 'string' ? globalFiches.find(g => g.id === arg) : null;
            const pre = (arg && typeof arg === 'object') ? arg : {};
            gfDraft = ex ? JSON.parse(JSON.stringify(ex)) : {
                id: 'g' + Date.now() + Math.floor(Math.random() * 1000), objet: pre.objet || '', critName: pre.critName || '', valeur: pre.valeur || '',
                crit: pre.crit || '', nodes: (pre.nodes || []).slice(), note: pre.note || '', photos: (pre.photos || []).slice()
            };
            gfDraft.isNew = !ex; gfDraft.fromGv = !!pre.fromGv; gfDraft.onSaved = pre.onSaved || null; gfDraft.addedPhotos = [];
            let ov = document.getElementById('gfOverlay');
            if (!ov) {
                ov = document.createElement('div'); ov.id = 'gfOverlay'; ov.className = 'gf-overlay';
                ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Fiche globale');
                document.body.appendChild(ov);
            }
            const crits = allCriteriaList();
            const byCat = {}; crits.forEach(x => { const k = x.cat || 'Autres critères'; (byCat[k] = byCat[k] || []).push(x); });
            ov.innerHTML = '<div class="gf-box"><h2>🔁 Fiche globale' + (gfDraft.num ? ' <small>' + gfEsc(fgRef(gfDraft)) + '</small>' : '') + '</h2>'
                + '<p class="gf-help">Pour un désordre qui se <b>répète</b> sur plusieurs éléments. Pour un seul élément, enregistrez une <b>fiche spécifique</b> depuis la fiche du local.</p>'
                + '<label for="gfCrit">1. Critère concerné</label><select id="gfCrit" onchange="gfPickCrit(this.value)"><option value="">— Choisir —</option>'
                + Object.keys(byCat).map(cat => '<optgroup label="' + gfAttr(cat) + '">' + byCat[cat].map(x => '<option value="' + gfAttr(x.c.name) + '"' + (x.c.name === gfDraft.critName ? ' selected' : '') + '>' + gfEsc(x.c.critere) + '</option>').join('') + '</optgroup>').join('')
                + '</select>'
                + '<label>2. Constat <small>(désordre observé)</small></label><div id="gfConstat"></div>'
                + '<label for="gfCr">3. Criticité du désordre</label><select id="gfCr" onchange="gfDraft.crit=this.value"><option value="">— Choisir —</option>'
                + CRITICITES.map(x => '<option value="' + x.k + '"' + (x.k === gfDraft.crit ? ' selected' : '') + '>' + x.l + '</option>').join('') + '</select>'
                + '<label>4. Éléments concernés <small>(<span id="gfCount"></span>)</small></label>'
                + '<div><button type="button" class="gv-link" onclick="gfAll(true)">Tout cocher</button> <button type="button" class="gv-link" onclick="gfAll(false)">Tout décocher</button></div>'
                + '<div class="gf-nodes" id="gfNodes"></div>'
                + '<label for="gfObjet">5. Objet concerné <small>(nom de la fiche : ouvrants, façade, garde-corps…)</small></label>'
                + '<input id="gfObjet" value="' + gfAttr(gfDraft.objet) + '" oninput="gfDraft.objet=this.value">'
                + '<label for="gfNote">Remarque</label><textarea id="gfNote" rows="2" oninput="gfDraft.note=this.value">' + gfEsc(gfDraft.note) + '</textarea>'
                + '<label class="gv-btn gv-sec" style="cursor:pointer">📷 Ajouter des photos<input type="file" accept="image/*" multiple style="display:none" onchange="gfAddPhotos(this)"></label>'
                + '<div class="gf-thumbs" id="gfThumbs"></div>'
                + '<div class="gf-actions"><button type="button" class="btn btn-prev" onclick="gfCancel()">Annuler</button><button type="button" class="btn btn-save" onclick="gfSave()">Enregistrer la fiche globale</button></div></div>';
            ov.style.display = 'flex'; gfConstat(); gfRenderNodes(); gfThumbs();
        }
        const gfCrit = () => allCriteriaList().find(y => y.c.name === gfDraft.critName);
        function gfConstat() {
            const box = document.getElementById('gfConstat'); if (!box) return;
            const x = gfCrit();
            if (!x) { box.innerHTML = '<small>Choisissez d’abord un critère.</small>'; return; }
            if (x.c.options) {
                const opts = x.c.options.map((o, i) => ({ o, i })).filter(z => isDisorder(x.c, z.o)); // jamais « Satisfaisant » ni « Non observable »
                box.innerHTML = opts.length ? opts.map(z => '<button type="button" class="gv-btn gv-opt gv-opt-' + (gravityOf(x.c, z.o) || 'none') + (gfDraft.valeur === z.o ? ' sel' : '') + '" onclick="gfPickOpt(' + z.i + ')">' + gfEsc(z.o) + '</button>').join('') : '<small>Ce critère ne comporte aucun constat de désordre.</small>';
            }
            else box.innerHTML = '<input class="gv-in" placeholder="Décrivez le constat" value="' + gfAttr(gfDraft.valeur) + '" oninput="gfDraft.valeur=this.value.trim()">';
        }
        function gfPickCrit(name) {
            gfDraft.critName = name; gfDraft.valeur = '';
            const x = gfCrit(), o = document.getElementById('gfObjet');
            if (x && !gfDraft.objet && x.cat) { gfDraft.objet = x.cat; if (o) o.value = x.cat; }
            gfConstat(); gfRenderNodes();
        }
        function gfPickOpt(i) { gfDraft.valeur = gfCrit().c.options[i]; gfConstat(); }
        function gfToggle(el) { const set = new Set(gfDraft.nodes); if (el.checked) set.add(el.value); else set.delete(el.value); gfDraft.nodes = [...set]; gfCount(); }
        // Éléments proposés = uniquement ceux dont la fiche contient ce critère ; alertes si déjà renseigné ailleurs
        function gfRenderNodes() {
            const box = document.getElementById('gfNodes'); if (!box) return;
            const x = gfCrit();
            if (!x) { box.innerHTML = '<small>Choisissez d’abord un critère : seuls les éléments concernés seront proposés.</small>'; gfCount(); return; }
            const nodes = allNodesList().filter(n => critAppliesToNode(gfDraft.critName, n.id));
            gfDraft.nodes = gfDraft.nodes.filter(id => nodes.some(n => n.id === id));
            if (!nodes.length) { box.innerHTML = '<small>Aucun élément de la structure ne comporte ce critère. Créez d’abord les locaux concernés.</small>'; gfCount(); return; }
            box.innerHTML = nodes.map(n => {
                const own = String((((nodeData[n.id] || {}).fields) || {})[gfDraft.critName] || '').trim();
                const other = globalFiches.find(g => g.id !== gfDraft.id && g.critName === gfDraft.critName && (g.nodes || []).includes(n.id));
                const warn = (own && isDisorder(x.c, own) ? ' <small class="gf-warn">⚠ déjà saisi sur la fiche du local : ' + gfEsc(own) + '</small>' : '')
                    + (other ? ' <small class="gf-warn">🔁 déjà dans ' + gfEsc(fgRef(other)) + '</small>' : '');
                return '<label class="gf-node"><input type="checkbox" value="' + gfAttr(n.id) + '"' + (gfDraft.nodes.includes(n.id) ? ' checked' : '') + ' onchange="gfToggle(this)"> <span>' + gfEsc(n.label) + warn + '</span></label>';
            }).join('');
            gfCount();
        }
        function gfAll(v) { document.querySelectorAll('#gfOverlay .gf-nodes input').forEach(el => { el.checked = v; }); gfDraft.nodes = v ? allNodesList().filter(n => critAppliesToNode(gfDraft.critName, n.id)).map(n => n.id) : []; gfCount(); }
        function gfCount() { const e = document.getElementById('gfCount'); if (e) e.textContent = vtbCountLabel(gfDraft.nodes.length, 'élément sélectionné', 'éléments sélectionnés'); }
        async function gfAddPhotos(input) {
            const files = Array.from(input.files); input.value = '';
            for (const f of files) { const r = await storePhotoFile(f); if (r) { gfDraft.photos.push(r.id); gfDraft.addedPhotos.push(r.id); } }
            gfThumbs();
        }
        function gfThumbs() {
            const box = document.getElementById('gfThumbs'); if (!box || !gfDraft) return;
            box.innerHTML = '';
            gfDraft.photos.forEach(pid => {
                const img = document.createElement('img'); img.alt = 'Photo';
                img.onclick = () => openPhotoAnnotator(pid, p => {
                    gfDraft.photos = gfDraft.photos.filter(x => x !== p); gfDraft.addedPhotos = gfDraft.addedPhotos.filter(x => x !== p);
                    const g = globalFiches.find(x => x.id === gfDraft.id); if (g) g.photos = (g.photos || []).filter(x => x !== p);
                    if (gfDraft.fromGv) gv.dropPend(p);
                    delete photoAnnotations[p]; saveData(); deletePhoto(p); gfThumbs();
                });
                box.appendChild(img); getPhotoURL(pid).then(u => { if (u) img.src = u; });
            });
        }
        function gfClose() { const ov = document.getElementById('gfOverlay'); if (ov) ov.style.display = 'none'; gfDraft = null; }
        function gfCancel() { if (gfDraft && gfDraft.addedPhotos.length) deletePhotos(gfDraft.addedPhotos); gfClose(); }
        async function gfSave() {
            const x = gfCrit();
            if (!x) { showToast('Choisissez un critère.', 'error'); return; }
            if (!gfDraft.valeur || !isDisorder(x.c, gfDraft.valeur)) { showToast('Choisissez un constat qui correspond à un désordre.', 'error'); return; }
            if (!gfDraft.crit) { showToast('Choisissez la criticité du désordre.', 'error'); return; }
            if (!gfDraft.nodes.length) { showToast('Cochez au moins un élément concerné.', 'error'); return; }
            if (gfDraft.nodes.length === 1 && !(await uiConfirm('Un seul élément est concerné : une fiche spécifique serait plus adaptée.\nCréer quand même une fiche globale ?', { okLabel: 'Créer quand même' }))) return;
            fgEnsureNums();
            const prevRec = globalFiches.find(g => g.id === gfDraft.id);
            const num = prevRec && prevRec.num ? prevRec.num : globalFiches.reduce((m, g) => Math.max(m, Number(g.num) || 0), 0) + 1;
            const rec = { id: gfDraft.id, num, objet: (gfDraft.objet || '').trim() || x.cat || '', critName: x.c.name, critere: x.c.critere, cat: x.cat || '',
                valeur: gfDraft.valeur, gravity: x.c.options ? (gravityOf(x.c, gfDraft.valeur) || 'orange') : 'orange', crit: gfDraft.crit,
                nodes: gfDraft.nodes.slice(), note: (gfDraft.note || '').trim(), photos: gfDraft.photos.slice(), ts: new Date().toISOString() };
            const i = globalFiches.findIndex(g => g.id === rec.id);
            if (i >= 0) globalFiches[i] = rec; else globalFiches.push(rec);
            logAction(i >= 0 ? 'fiche_globale_modif' : 'fiche_globale', null, fgRef(rec) + ' · ' + rec.objet + ' — ' + rec.critere + ' : ' + rec.valeur + ' (' + critLabel(rec.crit) + ', ' + vtbCountLabel(rec.nodes.length, 'élément', 'éléments') + ')');
            const cb = gfDraft.onSaved; gfClose(); saveData(); renderTree(); if (cb) cb(rec); else showToast(fgRef(rec) + ' enregistrée : ' + vtbCountLabel(rec.nodes.length, 'élément mis à jour', 'éléments mis à jour') + ' dans la structure.', 'success');
        }
        function removeGlobalFiche(id, withPhotos) {
            const i = globalFiches.findIndex(g => g.id === id); if (i < 0) return;
            const g = globalFiches.splice(i, 1)[0];
            const ph = withPhotos ? (g.photos || []).slice() : [];
            ph.forEach(p => { delete photoAnnotations[p]; });
            saveData();                       // d'abord la référence, puis les blobs (jamais d'id orphelin en base)
            if (ph.length) deletePhotos(ph);
            renderTree();
        }
        async function deleteGlobalFiche(id) {
            const g = globalFiches.find(x => x.id === id); if (!g) return;
            if (!(await uiConfirm('Supprimer cette fiche globale ?', { okLabel: 'Supprimer', danger: true }))) return;
            logAction('suppression_fiche_globale', null, g.objet + ' — ' + g.critere);
            removeGlobalFiche(id, true);
        }
        // Un élément supprimé sort des fiches globales ; une fiche sans élément disparaît (photos comprises).
        function pruneGlobalFiches(nodeIds, photoIds) {
            globalFiches = globalFiches.filter(g => {
                g.nodes = (g.nodes || []).filter(n => !nodeIds.includes(n));
                if (g.nodes.length) return true;
                photoIds.push(...(g.photos || [])); return false;
            });
        }
        // ---- Liste des fiches globales : recherche + filtre criticité + accès depuis partout ----
        const glState = { q: '', crit: '', node: '' };
        const glNorm = t => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const glHay = g => glNorm([fgRef(g), g.objet, g.cat, g.critere, g.valeur, g.note, critLabel(g.crit), (g.nodes || []).map(nodePathLabel).join(' ')].join(' '));
        function glFiltered() {
            const terms = glNorm(glState.q).trim().split(/\s+/).filter(Boolean);
            return globalFiches.filter(g => (!glState.crit || g.crit === glState.crit) && (!glState.node || (g.nodes || []).includes(glState.node)) && terms.every(t => glHay(g).includes(t)))
                .sort((a, b) => critRank(a.crit) - critRank(b.crit) || (Number(a.num) || 0) - (Number(b.num) || 0));
        }
        function glCardHTML(g) {
            const paths = (g.nodes || []).map(nodePathLabel).filter(Boolean);
            return '<div class="gf-card gl-card"><div><b>' + gfEsc(fgRef(g)) + '</b> · <b>' + gfEsc(g.objet) + '</b> — ' + gfEsc(g.critere) + ' : <span class="gl-' + (g.gravity === 'red' ? 'red' : 'orange') + '">' + gfEsc(g.valeur) + '</span> '
                + '<span class="gf-badge gf-badge-' + gfAttr(g.crit) + '">' + gfEsc(critLabel(g.crit)) + '</span></div>'
                + (g.note ? '<div class="gf-sub">' + gfEsc(g.note) + '</div>' : '')
                + '<details><summary>' + vtbCountLabel(paths.length, 'élément concerné', 'éléments concernés') + ((g.photos || []).length ? ' · 📷 ' + g.photos.length : '') + '</summary><ul class="gl-paths">' + paths.map(p => '<li>' + gfEsc(p) + '</li>').join('') + '</ul></details>'
                + '<div class="gl-act"><button type="button" class="gv-link" onclick="openGlobalFiche(\'' + g.id + '\')">✏️ Modifier</button>'
                + '<button type="button" class="gv-link" onclick="glShowInTree(\'' + g.id + '\')">📍 Voir dans la structure</button>'
                + '<button type="button" class="gv-link" onclick="deleteGlobalFiche(\'' + g.id + '\')">🗑 Supprimer</button></div></div>';
        }
        function glMount(host) {
            if (!host.querySelector('.gl-res')) {
                host.innerHTML = '<div class="gl-bar"><input type="search" class="gl-search" placeholder="🔎 Rechercher : objet, critère, local, FG-02…" autocomplete="off" oninput="glSet(\'q\', this.value)">'
                    + '<div class="gl-chips">' + [['', 'Toutes']].concat(CRITICITES.map(c => [c.k, c.l])).map(p => '<button type="button" class="gl-chip" data-k="' + p[0] + '" onclick="glSet(\'crit\', \'' + p[0] + '\')">' + gfEsc(p[1]) + '</button>').join('') + '</div></div>'
                    + '<div class="gl-nodechip"></div><div class="gl-res"></div>';
            }
            const inp = host.querySelector('.gl-search'); if (document.activeElement !== inp && inp.value !== glState.q) inp.value = glState.q;
            host.querySelectorAll('.gl-chip[data-k]').forEach(b => b.classList.toggle('on', b.dataset.k === glState.crit));
            host.querySelector('.gl-nodechip').innerHTML = glState.node ? '<button type="button" class="gl-chip on" onclick="glSet(\'node\', \'\')">📍 ' + gfEsc(nodePathLabel(glState.node) || 'Local') + ' ✕</button>' : '';
            const list = glFiltered();
            host.querySelector('.gl-res').innerHTML = !globalFiches.length ? '<p class="gf-empty">Aucune fiche globale pour le moment.</p>'
                : list.length ? '<p class="gf-sub">' + list.length + ' / ' + vtbCountLabel(globalFiches.length, 'fiche', 'fiches') + '</p>' + list.map(glCardHTML).join('')
                : '<p class="gf-empty">Aucune fiche ne correspond à la recherche.</p>';
        }
        function glSet(k, v) { glState[k] = v; glRefresh(); }
        function glRefresh() { document.querySelectorAll('#globalList, .gl-host').forEach(glMount); }
        function renderGlobalList() { fgEnsureNums(); glRefresh(); }
        function openGlobalList(nodeId) {
            glState.q = ''; glState.crit = ''; glState.node = nodeId || '';
            let ov = document.getElementById('glOverlay');
            if (!ov) {
                ov = document.createElement('div'); ov.id = 'glOverlay'; ov.className = 'gl-ov';
                ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Fiches globales');
                ov.innerHTML = '<div class="gf-box"><div class="gl-head"><h2>🔁 Fiches globales</h2><button type="button" class="btn btn-prev" onclick="closeGlobalList()">Fermer</button></div><div class="gl-host"></div>'
                    + '<button type="button" class="btn btn-save" style="width:100%;margin-top:10px" onclick="openGlobalFiche()">＋ Nouvelle fiche globale</button></div>';
                document.body.appendChild(ov);
            }
            ov.style.display = 'flex'; glRefresh();
        }
        function closeGlobalList() { const ov = document.getElementById('glOverlay'); if (ov) ov.style.display = 'none'; }
        async function glShowInTree(id) {
            treeFocusFiche = id; glScroll = true; closeGlobalList();
            const g = document.getElementById('gvOverlay');
            if (g && g.classList.contains('open')) await gv.editStructure(); else goToStep(3);
            renderTree();
        }

        function buildCritRowHTML(c) {
            let stateHtml;
            if (!c.options) {
                stateHtml = `<input type="text" name="${c.name}">`;
            } else {
                stateHtml = '<div class="radio-group"' + (c.positive ? ' data-positive="1"' : '') + '>' + c.options.map((opt, oi) => {
                    const id = 'm_' + c.name + '_' + oi;
                    return `<input type="radio" name="${c.name}" id="${id}" value="${opt}"><label for="${id}">${opt}</label>`;
                }).join('') + '</div>';
            }
            const photoBtn = '<span class="crit-photo-wrap">'
                + '<button type="button" class="crit-photo-btn" onclick="this.nextElementSibling.click()" title="Photo pour ce critère" aria-label="Photo pour ce critère">'
                + '&#128247;<span class="crit-photo-badge">0</span>'
                + '</button>'
                + `<input type="file" accept="image/*" multiple style="display:none" data-crit="${c.name}" onchange="handleNodeCritPhoto(event)">`
                + '</span>';
            const critSel = `<select class="crit-sel" name="${c.name}__crit" aria-label="Criticité du désordre" style="display:none"><option value="">Criticité…</option>`
                + CRITICITES.map(x => `<option value="${x.k}">${x.l}</option>`).join('') + '</select>'
                + `<select class="crit-sel" name="${c.name}__delai" aria-label="Délai d'intervention" style="display:none"><option value="">Délai…</option>`
                + DELAIS.map(x => `<option value="${x.k}">${x.l}</option>`).join('') + '</select>';
            return `<div class="crit-row"><div class="crit-label">${escapeHtml(c.critere)}</div><div class="crit-state">${stateHtml}${photoBtn}${critSel}</div><div class="crit-photo-thumbs" id="critPhotoThumbs_${escapeHtml(c.name)}"></div></div>`;
        }

        function toggleAccordion(headerEl) {
            const item = headerEl.parentElement;
            const body = item.querySelector('.accordion-body');
            const arrow = headerEl.querySelector('.accordion-arrow');
            const isOpen = body.style.display !== 'none';
            body.style.display = isOpen ? 'none' : 'block';
            arrow.innerHTML = isOpen ? '&#9656;' : '&#9662;';
        }

        function updateAccordionCounts() {
            refreshCritSelects();
            document.querySelectorAll('#modalBody .accordion-item').forEach(item => {
                const badge = item.querySelector('.accordion-count');
                if (item.classList.contains('section-na')) {
                    if (badge) { badge.textContent = 'N/A'; badge.classList.remove('accordion-count-full'); badge.classList.add('accordion-count-na'); }
                    return;
                }
                const rows = item.querySelectorAll('.crit-row');
                let answered = 0;
                rows.forEach(row => {
                    const radio = row.querySelector('input[type="radio"]:checked');
                    const text = row.querySelector('input[type="text"]');
                    if (radio || (text && text.value.trim() !== '')) answered++;
                });
                if (badge) {
                    badge.classList.remove('accordion-count-na');
                    badge.textContent = answered + '/' + rows.length;
                    badge.classList.toggle('accordion-count-full', answered === rows.length && rows.length > 0);
                }
            });
        }

        // Applique l'état visuel Oui/Non d'une catégorie optionnelle sans toucher aux valeurs saisies
        // (utilisé au chargement de la fiche, pour restaurer l'état sauvegardé).
        function applySectionNAVisual(item, value) {
            const oui = item.querySelector('.na-btn[data-na="oui"]');
            const non = item.querySelector('.na-btn[data-na="non"]');
            if (oui) oui.classList.toggle('na-active-oui', value === 'oui');
            if (non) non.classList.toggle('na-active-non', value === 'non');
            item.classList.toggle('section-na', value === 'non');
        }

        // Bascule Oui/Non déclenchée par l'utilisateur : en plus de l'état visuel, "Non" vide les
        // critères de la section (ils ne s'appliquent plus à ce lieu) pour ne pas garder une
        // valeur fantôme cachée derrière le badge "N/A".
        function setSectionNA(btn, slug, value) {
            const item = btn.closest('.accordion-item');
            if (!item) return;
            const hidden = item.querySelector(`input[name="${slug}"]`);
            if (hidden) hidden.value = value;
            applySectionNAVisual(item, value);
            if (value === 'non') {
                item.querySelectorAll('.crit-row input[type="radio"]').forEach(r => r.checked = false);
                item.querySelectorAll('.crit-row input[type="text"]').forEach(t => t.value = '');
                item.querySelector('.accordion-body').style.display = 'none';
                item.querySelector('.accordion-arrow').innerHTML = '&#9656;';
            }
            updateAccordionCounts();
            saveNodeForm();
        }

        function buildTableHTML(criteria) {
            const groups = groupCriteria(criteria);
            let html = '<div class="accordion">';
            groups.forEach((g, gi) => {
                const open = gi === 0;
                const optional = OPTIONAL_CATEGORIES.includes(g.cat);
                const slug = optional ? catSlug(g.cat) : '';
                // Toggle Oui/Non : "cette catégorie existe-t-elle ici ?" — non répondu = comportement normal.
                const naToggle = optional ? `<span class="accordion-na-toggle" onclick="event.stopPropagation()">
                        <span>Présent ?</span>
                        <button type="button" class="na-btn" data-na="oui" onclick="setSectionNA(this,'${slug}','oui')">Oui</button>
                        <button type="button" class="na-btn" data-na="non" onclick="setSectionNA(this,'${slug}','non')">Non</button>
                        <input type="hidden" name="${slug}" value="">
                    </span>` : '';
                html += `<div class="accordion-item" data-cat-slug="${slug}">
                    <div class="accordion-header" onclick="toggleAccordion(this)">
                        <span class="accordion-arrow">${open ? '&#9662;' : '&#9656;'}</span>
                        <span class="accordion-title">${escapeHtml(g.cat)}</span>
                        ${naToggle}
                        <span class="accordion-count">0/${g.items.length}</span>
                    </div>
                    <div class="accordion-body" style="display:${open ? 'block' : 'none'}">
                        ${g.items.map(buildCritRowHTML).join('')}
                    </div>
                </div>`;
            });
            html += '</div>';
            return html + `
                <div class="section-extras">
                    <div class="form-group"><label>Observation :</label><textarea name="obs_node" rows="3"></textarea></div>
                    <div class="form-group">
                        <label>Photos :</label>
                        <div class="camera-options">
                            <div class="btn-camera">&#128247; Photo<input type="file" accept="image/*" capture="environment" onchange="handleNodePhoto(event)"></div>
                            <div class="btn-gallery">&#128193; Galerie<input type="file" accept="image/*" multiple onchange="handleNodePhoto(event)"></div>
                        </div>
                        <div id="modalPreview" class="photo-preview-container"></div>
                    </div>
                </div>`;
        }

        function findNode(id, node = structureTree) {
            if (!node) return null;
            if (node.id === id) return node;
            for (let child of (node.children || [])) {
                let found = findNode(id, child);
                if (found) return found;
            }
            return null;
        }

        function nodeHasData(id) {
            if (globalFiches.some(g => (g.nodes || []).includes(id))) return true;
            const d = nodeData[id];
            if (!d) return false;
            if (d.photos && d.photos.length > 0) return true;
            return Object.entries(d.fields || {}).some(([k, v]) => !k.startsWith('na_') && v && String(v).trim() !== '');
        }


        // --- Filtre anomalies : pire gravité d'un nœud / de son sous-arbre ---
        let treeFilterAnomalies = false;
        let _gravCache = new Map();
        const GRANK = { red: 2, orange: 1 };
        function nodeOwnGravity(node) {
            if (node.type === 'batiment') return null;
            const f = (nodeData[node.id] || {}).fields || {};
            let worst = null;
            groupCriteria(templateForType(node.type).criteria).forEach(g => {
                if (OPTIONAL_CATEGORIES.includes(g.cat) && f[catSlug(g.cat)] === 'non') return;
                g.items.forEach(c => {
                    const v = String(f[c.name] == null ? '' : f[c.name]).trim();
                    const gr = c.options ? gravityOf(c, v) : (v ? 'orange' : null);
                    if ((GRANK[gr] || 0) > (GRANK[worst] || 0)) worst = gr;
                });
            });
            return worst;
        }
        function subtreeGravity(node) {
            if (_gravCache.has(node.id)) return _gravCache.get(node.id);
            let worst = nodeGravity(node);
            (node.children || []).forEach(c => {
                const gr = subtreeGravity(c);
                if ((GRANK[gr] || 0) > (GRANK[worst] || 0)) worst = gr;
            });
            _gravCache.set(node.id, worst);
            return worst;
        }

        function nodeBadge(node) {
            const g = nodeGravity(node);
            return g === 'red' ? ' &#128308;' : g === 'orange' ? ' &#128992;' : '';
        }

        function renderNode(node, depth) {
            if (treeFilterAnomalies && node.id !== 'root' && !subtreeGravity(node)) return '';
            const hasChildren = node.children && node.children.length > 0;
            const canAdd = node.type === 'batiment' || true; // tout élément peut recevoir des sous-éléments
            const canDelete = node.id !== 'root';
            const filled = node.id !== 'root' && nodeHasData(node.id);
            const gfs = node.id !== 'root' ? nodeGlobals(node.id) : [];
            const hl = _hlSet && _hlSet.has(node.id) ? ' tree-hl' : '';
            let html = `<div class="tree-node${hl}" data-id="${node.id}" style="margin-left:${depth * 22}px">
                <div class="tree-node-row">
                    <span class="tree-toggle" onclick="toggleNode('${node.id}')">${hasChildren ? (node.collapsed ? '&#9656;' : '&#9662;') : ''}</span>
                    <span class="tree-icon">${TYPE_ICONS[node.type] || '📦'}</span>
                    <span class="tree-label" onclick="gv.openAt('${node.id}')">${escapeHtml(node.label)}</span>
                    ${filled ? '<span class="tree-filled-badge">&#10004;</span>' : ''}${nodeBadge(node)}${gfs.length ? `<span class="tree-fg" role="button" aria-label="Fiches globales de cet élément" onclick="openGlobalList('${node.id}')">&#128257; ${gfs.length}</span>` : ''}
                    <span class="tree-actions">
                        <button type="button" title="Renommer" onclick="renameNode('${node.id}')" aria-label="Renommer">&#9998;</button>
                        ${canDelete ? `<button type="button" title="Dupliquer" onclick="duplicateNode('${node.id}')" aria-label="Dupliquer">&#128203;</button>` : ''}
                        <button type="button" title="Ajouter un élément" onclick="showAddMenu('${node.id}', event)" aria-label="Ajouter un élément">&#10133;</button>
                        ${canDelete ? `<button type="button" title="Supprimer" onclick="deleteNode('${node.id}')" aria-label="Supprimer">&#128465;</button>` : ''}
                    </span>
                </div>`;
            if (hasChildren && (!node.collapsed || treeFilterAnomalies || _hlAnc.has(node.id))) {
                html += node.children.map(c => renderNode(c, depth + 1)).join('');
            }
            html += `</div>`;
            return html;
        }

        function renderTree() {
            try { renderGlobalList(); } catch (e) { /* liste globale non disponible */ }
            const container = document.getElementById('treeContainer');
            if (!container) return;
            if (!structureTree) structureTree = defaultTree();
            _gravCache = new Map();
            const fg = treeFocusFiche ? globalFiches.find(g => g.id === treeFocusFiche) : null;
            _hlSet = fg ? new Set(fg.nodes || []) : null; _hlAnc = new Set();
            if (_hlSet) (function mark(n) { let has = _hlSet.has(n.id); (n.children || []).forEach(c => { if (mark(c)) has = true; }); if (has) _hlAnc.add(n.id); return has; })(structureTree);
            const banner = fg ? '<div class="fg-focus">&#128205; ' + gfEsc(fgRef(fg)) + ' — ' + gfEsc(fg.objet) + ' : ' + vtbCountLabel((fg.nodes || []).length, 'élément surligné', 'éléments surlignés') + ' <button type="button" class="gv-link" onclick="treeFocusFiche=null;renderTree()">Effacer</button></div>' : '';
            container.innerHTML = banner + renderNode(structureTree, 0);
            if (glScroll) { glScroll = false; const f = container.querySelector('.tree-hl'); if (f && f.scrollIntoView) f.scrollIntoView({ block: 'center' }); }
        }

        function toggleNode(id) {
            const node = findNode(id);
            if (!node) return;
            node.collapsed = !node.collapsed;
            renderTree();
        }

        function countChildrenWithPrefix(node, prefix) {
            return (node.children || []).filter(c => c.label.startsWith(prefix)).length;
        }

        function closeAddMenu() {
            const m = document.getElementById('activeAddMenu');
            if (m) m.remove();
        }
        document.addEventListener('click', closeAddMenu);

        function showAddMenu(parentId, evt) {
            evt.stopPropagation();
            closeAddMenu();
            const node = findNode(parentId);
            if (!node) return;
            const have = new Set((node.children || []).map(c => c.label));
            let options;
            if (node.type === 'batiment') {
                options = [];
                selectedEBs().forEach(eb => {
                    const exists = (node.children || []).some(n => n.type === 'eb' && ((eb.dataId && n.dataId === eb.dataId) || (!eb.dataId && n.label === eb.label)));
                    if (!exists) options.push(['eb', eb.label, eb.label, eb.dataId]);
                });
                selectedAEs().forEach(ae => {
                    const exists = (node.children || []).some(n => n.type === 'ae' && ((ae.dataId && n.dataId === ae.dataId) || (!ae.dataId && n.label === ae.label)));
                    if (!exists) options.push(['ae', ae.label, ae.label, ae.dataId]);
                });
                options.push(['ae', 'Aire extérieure', '?ae']);
                options.push(['eb', 'Autre élément bâti', '?eb']);
            }
            else if (node.type === 'eb') {
                const nextUp = (() => { let k = 1; while (have.has('N+' + k)) k++; return k; })(), nextDown = (() => { let k = 1; while (have.has('N-' + k)) k++; return k; })();
                options = []; if (!have.has('RDC')) options.push(['etage', 'RDC', 'RDC']);
                options.push(['etage', 'N+' + nextUp, 'N+' + nextUp], ['etage', 'N+X…', '?+'], ['cave', 'N-' + nextDown, 'N-' + nextDown], ['cave', 'N-X…', '?-']);
                ['Façades','Toitures','Clos-couvert'].forEach(x=>options.push(['exterieur',x,x]));
            } else if (node.type === 'ae') { options = []; ['Sols','Accès','Limites','Végétaux','Équipements','Avoisinants'].forEach(x=>options.push(['exterieur',x,x])); }
            else { options = [['zone', 'Local'], ['zone', 'Circulation horizontale'], ['escalier', 'Circulation verticale'], ['exterieur', 'Scène d’observation'], ['zone', 'Autre élément']]; }
            const menu = document.createElement('div');
            menu.className = 'tree-add-menu';
            menu.id = 'activeAddMenu';
            options.forEach(([type, label, exact, dataId]) => {
                const b = document.createElement('button');
                b.type = 'button';
                b.textContent = (TYPE_ICONS[type] || '📦') + ' ' + label;
                b.onclick = async (e) => {
                    e.stopPropagation(); closeAddMenu();
                    if (exact === '?eb') {
                        const name = await uiPrompt('Nom de l’élément bâti :', { placeholder: 'Nom de l’EB', maxLength: 120, okLabel: 'Ajouter' });
                        if (!name || !name.trim()) return;
                        addNode(parentId, type, label, name.trim(), '');
                    } else if (exact === '?ae') {
                        const name = await uiPrompt('Nom de l’aire extérieure :', { placeholder: 'Nom de l’AE', maxLength: 120, okLabel: 'Ajouter' });
                        if (!name || !name.trim()) return;
                        if ((node.children || []).some(n => n.type === 'ae' && n.label.trim().toLowerCase() === name.trim().toLowerCase())) { showToast('Une aire extérieure de ce nom existe déjà.', 'error'); return; }
                        addNode(parentId, type, label, name.trim(), '');
                    } else if (exact === '?+' || exact === '?-') { // niveau au numéro libre : N+X ou N-X
                        const v = await uiPrompt('Numéro du niveau (ex. 5) :', { placeholder: 'Ex. : 5', maxLength: 3, okLabel: 'Ajouter' });
                        const k = parseInt(String(v == null ? '' : v).replace(/[^0-9]/g, ''), 10);
                        if (!k) return;
                        addNode(parentId, type, label, (exact === '?+' ? 'N+' : 'N-') + k);
                    } else addNode(parentId, type, label, exact || null, dataId || '');
                };
                menu.appendChild(b);
            });
            document.body.appendChild(menu);
            const rect = evt.target.getBoundingClientRect();
            menu.style.top = (rect.bottom + window.scrollY) + 'px';
            menu.style.left = (rect.left + window.scrollX) + 'px';
        }

        function addNode(parentId, type, baseLabel, exactLabel, dataId = '') {
            const parent = findNode(parentId);
            if (!parent) return;
            if (parent.type === 'batiment' && (type === 'eb' || type === 'ae') && (parent.children || []).some(n => n.type === type && ((dataId && n.dataId === dataId) || (exactLabel && n.label === exactLabel)))) { showToast('Cet élément existe déjà dans le Cheminement.', 'error'); return; }
            const id = 'n' + Date.now() + Math.floor(Math.random() * 1000);
            let label;
            if (exactLabel) {
                label = exactLabel; // niveaux nommés explicitement (RDC, N+1, N-2…)
            } else if (type === 'etage') {
                // Le 1er niveau créé est le RDC, les suivants sont numérotés (Étage 1, Étage 2, ...)
                const existingEtages = (parent.children || []).filter(c => c.type === 'etage').length;
                label = existingEtages === 0 ? 'RDC' : 'Étage ' + existingEtages;
            } else {
                const count = countChildrenWithPrefix(parent, baseLabel) + 1;
                label = baseLabel + ' ' + count;
            }
            parent.children = parent.children || [];
            parent.children.push({ id, type, label: label, collapsed: false, children: [], dataId: (type === 'eb' || type === 'ae') ? (dataId || '') : undefined });
            logAction('ajout_element', id, TYPE_LABELS[type] || type);
            parent.collapsed = false;
            saveData();
            renderTree();
        }

        // --- Copier un local / étage (sous-éléments et réponses inclus) ---
        // Nouveaux ids de nœuds ; photos et observation libre (obs_node) NON copiées : propres au lieu d'origine.
        let _idSeq = 0;
        function newNodeId() { return 'n' + Date.now() + '_' + (++_idSeq) + Math.floor(Math.random() * 1000); }

        function cloneNodeDeep(n) {
            const nid = newNodeId();
            const nd = nodeData[n.id];
            if (nd) {
                const fields = Object.assign({}, nd.fields || {});
                delete fields.obs_node;
                Object.keys(fields).forEach(k => { if (k.endsWith('__lien')) delete fields[k]; });
                nodeData[nid] = { fields, photos: [], critPhotos: {} };
            }
            return { id: nid, type: n.type, label: n.label, collapsed: !!n.collapsed, children: (n.children || []).map(cloneNodeDeep) };
        }

        async function duplicateNode(id) {
            if (id === 'root') return;
            let parent = null;
            (function find(n) { (n.children || []).forEach(c => { if (c.id === id) parent = n; else if (!parent) find(c); }); })(structureTree);
            if (!parent) return;
            const idx = parent.children.findIndex(c => c.id === id);
            const src = parent.children[idx];
            if (!(await uiConfirm("Dupliquer « " + src.label + " » avec ses réponses et sous-éléments ?\n(Les photos et l'observation libre ne sont pas copiées.)", { okLabel: 'Dupliquer' }))) return;
            const copy = cloneNodeDeep(src);
            logAction('duplication', id, 'copie de ' + src.label);
            const m = src.label.match(/^(.*?)(\d+)$/);
            if (m) {
                const nums = parent.children.map(c => { const mm = c.label.match(/^(.*?)(\d+)$/); return mm && mm[1] === m[1] ? parseInt(mm[2], 10) : 0; });
                copy.label = m[1] + (Math.max(...nums) + 1);
            } else if (src.type === 'etage') {
                copy.label = 'Étage ' + parent.children.filter(c => c.type === 'etage').length;
            } else {
                copy.label = src.label + ' (copie)';
            }
            if (m || src.type === 'etage') parent.children.push(copy); else parent.children.splice(idx + 1, 0, copy); // numérotés : à la fin, cohérent avec les numéros
            saveData();
            renderTree();
        }

        async function renameNode(id) {
            const node = findNode(id);
            if (!node) return;
            const newLabel = await uiPrompt("Renommer cet élément :", { value: node.label, maxLength: 80, okLabel: 'Renommer' });
            if (newLabel && newLabel.trim() !== '') {
                logAction('renommage', id, node.label + ' → ' + newLabel.trim());
                node.label = newLabel.trim();
                saveData();
                renderTree();
            }
        }

        async function deleteNode(id) {
            if (!(await uiConfirm("Supprimer cet élément et tout son contenu (sous-éléments compris) ?", { okLabel: 'Supprimer', danger: true }))) return;
            logAction('suppression', null, nodePathLabel(id));
            const removedPhotoIds = [], removedNodeIds = [];
            function removeRec(node) {
                removedPhotoIds.push(...photoIdsOfNodeData(nodeData[node.id])); removedNodeIds.push(node.id);
                delete nodeData[node.id];
                (node.children || []).forEach(removeRec);
            }
            function findParentAndRemove(node) {
                for (let i = 0; i < (node.children || []).length; i++) {
                    if (node.children[i].id === id) {
                        removeRec(node.children[i]);
                        node.children.splice(i, 1);
                        return true;
                    }
                    if (findParentAndRemove(node.children[i])) return true;
                }
                return false;
            }
            findParentAndRemove(structureTree);
            pruneGlobalFiches(removedNodeIds, removedPhotoIds);
            removedPhotoIds.forEach(pid => { delete photoAnnotations[pid]; });
            saveData();
            deletePhotos(removedPhotoIds);
            renderTree();
        }

        function openNodeForm(nodeId) {
            const node = findNode(nodeId);
            if (!node) return;
            if (node.type === 'batiment') { goToStep(1); return; }
            if (node.type === 'eb' || node.type === 'ae') { node.collapsed = !node.collapsed; saveData(); renderTree(); return; }
            currentModalNodeId = nodeId;
            logAction('ouverture_fiche', nodeId); saveDataDebounced(false);
            const tpl = templateForType(node.type);
            document.getElementById('modalTitle').textContent = node.label + ' — ' + tpl.title;
            document.getElementById('modalBody').innerHTML = buildTableHTML(tpl.criteria);
            document.getElementById('modalBody').insertAdjacentHTML('afterbegin', nodeGlobalBannerHTML(nodeId));

            const data = (nodeData[nodeId] && nodeData[nodeId].fields) || {};
            for (const key in data) {
                const els = document.getElementsByName(key);
                Array.from(els).forEach(el => {
                    if (el.type === 'radio') { if (el.value === data[key]) el.checked = true; }
                    else el.value = data[key];
                });
            }
            document.querySelectorAll('#modalBody .accordion-item[data-cat-slug]').forEach(item => {
                const slug = item.getAttribute('data-cat-slug');
                if (slug && data[slug]) applySectionNAVisual(item, data[slug]);
            });
            renderNodePhotos();
            updateAccordionCounts();
            const critPhotos = (nodeData[nodeId] && nodeData[nodeId].critPhotos) || {};
            Object.keys(critPhotos).forEach(name => { updateNodeCritPhotoBadge(name); renderCritPhotoThumbs(name); });
            document.getElementById('nodeModalOverlay').style.display = 'flex';
        }

        async function handleNodePhoto(event) {
            const files = Array.from(event.target.files);
            const key = currentModalNodeId;
            event.target.value = "";
            if (!key) return;
            for (const file of files) {
                const res = await storePhotoFile(file);
                if (!res) continue;
                if (!nodeData[key]) nodeData[key] = { fields: {}, photos: [] };
                if (!nodeData[key].photos) nodeData[key].photos = [];
                nodeData[key].photos.push(res.id);
                logAction('photo', key);
                if (currentModalNodeId === key) renderNodePhotos();
                saveDataDebounced(true);
            }
        }

        function renderNodePhotos() {
            const container = document.getElementById('modalPreview');
            if (!container) return;
            container.innerHTML = "";
            const nodeId = currentModalNodeId;
            const photos = (nodeData[nodeId] && nodeData[nodeId].photos) || [];
            photos.forEach(photoId => {
                const img = document.createElement('img');
                img.alt = 'Photo';
                img.decoding = 'async';
                img.onclick = () => openPhotoAnnotator(photoId, (pid) => {
                    nodeData[nodeId].photos = (nodeData[nodeId].photos || []).filter(id => id !== pid);
                    renderNodePhotos();
                    saveData();              // d'abord la référence, puis le blob (jamais d'id orphelin en base)
                    deletePhoto(pid);
                });
                container.appendChild(img);
                getPhotoURL(photoId).then(url => { if (url) img.src = url; }); // chargement asynchrone
            });
        }

        function saveNodeForm() {
            if (!currentModalNodeId) return;
            const body = document.getElementById('modalBody');
            if (!nodeData[currentModalNodeId]) nodeData[currentModalNodeId] = { fields: {}, photos: [] };
            // On part des champs déjà enregistrés (dont visite_ras / visite_inaccessible / motif,
            // posés par la Visite guidée et absents du formulaire) puis on complète avec le formulaire.
            const fields = Object.assign({}, nodeData[currentModalNodeId].fields || {});
            body.querySelectorAll('input, textarea, select').forEach(el => {
                if (!el.name) return;
                if (el.type === 'radio') { if (el.checked) fields[el.name] = el.value; }
                else if (el.type === 'file') { /* ignore */ }
                else fields[el.name] = el.value;
            });
            Object.keys(fields).forEach(k => { if ((k.endsWith('__crit') || k.endsWith('__delai')) && !fields[k]) delete fields[k]; });
            nodeData[currentModalNodeId].fields = fields;
            saveData();
            renderTree();
        }

        function closeNodeModal(save) {
            if (save) { logAction('enregistrement_fiche', currentModalNodeId); saveNodeForm(); }
            document.getElementById('nodeModalOverlay').style.display = 'none';
            currentModalNodeId = null;
            checkFilledSections();
        }

        // ============================================================
        // MODULE PLANS & ANNOTATIONS (Étape 6)
        // ============================================================
        // Valeurs considérées comme un "désordre" pour la synthèse et les suggestions
        // de liaison marqueur ↔ observation. C'est une heuristique lexicale (pas une
        // analyse sémantique par critère) : à affiner si des critères sont ajoutés.
        const NEGATIVE_VALUES = ["Oui","Mauvais","Médiocre","Insatisfaisant","Cassé","Impossible",
            "Pas intègre","Non sécurisé","Affaissement","Fissuration","Gonflement",
            "à sécuriser immédiatement","Fissurées","Déboitées","Présentant des corrosions",
            "Bouchées","Débordantes","Difficile",
            "Fissuré","Nez de marche","Bande de vigilance","Barre de seuil","Charnière","Poignée","Ferme-porte"];
        const MEDIUM_VALUES = ["Passable","Lacunaire"];

        let currentPlanIndex = -1;
        let planTool = 'pan';
        let pendingRoomMarkerId = null; // local choisi avant de toucher son emplacement sur le plan
        let planColor = '#FB394A';
        let planView = { scale: 1, offsetX: 0, offsetY: 0 };
        let planCanvas = null, planCtx = null, planImageEl = null;
        let planPointers = new Map();
        let planPinchStartDist = null, planPinchStartScale = null;
        let planDragStart = null;
        let planDrawingAnnot = null;
        let planMinScale = 0.2, planMaxScale = 6, planTap = null, planPinch = null, planMoving = null;
        const planDpr = () => Math.min(window.devicePixelRatio || 1, 2.5);

        // --- Collecte des observations (désordres) pour suggestion auto + synthèse PDF ---
        function collectAllObservations() {
            const results = [];
            (function walk(node, path) {
                if (node.type !== 'batiment') {
                    const nd = nodeData[node.id] || {};
                    const f = nd.fields || {};
                    groupCriteria(templateForType(node.type).criteria).forEach(g => {
                        if (OPTIONAL_CATEGORIES.includes(g.cat) && f[catSlug(g.cat)] === 'non') return;
                        g.items.forEach(c => {
                            const v = String(f[c.name] == null ? '' : f[c.name]).trim();
                            const gravity = c.options ? gravityOf(c, v) : (v ? 'orange' : null);
                            if (gravity === 'red' || gravity === 'orange') {
                                results.push({ nodeId: node.id, critName: c.name, label: path.join(' > ') + ' — ' + c.critere, value: v, gravity, crit: String(f[c.name + '__crit'] || ''), delai: String(f[c.name + '__delai'] || '') });
                            }
                        });
                    });
                }
                (node.children || []).forEach(ch => walk(ch, node.type === 'batiment' ? [ch.label] : path.concat(ch.label)));
            })(structureTree || defaultTree(), []);
            return results;
        }

        // --- Gestion des plans (liste, import, suppression) ---
        function renderPlansUI() {
            if (!window.__planKeep) window.__planKeep = planViewSnapshot();
            const sel = document.getElementById('planSelect');
            const toolbar = document.getElementById('planToolbar');
            const emptyMsg = document.getElementById('planEmptyMsg');
            if (!sel) return;
            sel.innerHTML = '';
            plansData.forEach((p, idx) => {
                const opt = document.createElement('option');
                opt.value = idx; const nAn = (p.annotations || []).length; opt.textContent = p.name + (nAn ? '  ● ' + nAn + ' repère' + (nAn > 1 ? 's' : '') : '');
                sel.appendChild(opt);
            });
            if (plansData.length === 0) {
                toolbar.style.display = 'none';
                emptyMsg.style.display = 'block';
                currentPlanIndex = -1;
                return;
            }
            toolbar.style.display = 'block';
            emptyMsg.style.display = 'none';
            if (currentPlanIndex < 0 || currentPlanIndex >= plansData.length) currentPlanIndex = 0;
            sel.value = currentPlanIndex;
            if (!planCanvas) initPlanCanvasEvents();
            loadPlanCanvas();
            renderAnnotationList();
        }

        function selectPlan(idxStr) {
            trkStop(); currentPlanIndex = parseInt(idxStr, 10);
            loadPlanCanvas();
            renderAnnotationList();
        }

        // Import d'un plan : image, ou PDF (chaque page est rendue en image via PDF.js, 10 pages max).
        const PDF_MAX_PAGES = 10;
        async function pdfToImageFiles(file) {
            const lib = window['pdfjs-dist/build/pdf'];
            if (!lib) throw new Error('PDF.js indisponible');
            if (!lib.GlobalWorkerOptions.workerSrc) {
                lib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
            }
            const pdf = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
            const n = Math.min(pdf.numPages, PDF_MAX_PAGES);
            const out = [];
            for (let i = 1; i <= n; i++) {
                const page = await pdf.getPage(i);
                const base = page.getViewport({ scale: 1 });
                const vp = page.getViewport({ scale: Math.min(3, 2000 / Math.max(base.width, base.height)) });
                const cv = document.createElement('canvas');
                cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
                const ctx = cv.getContext('2d');
                ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height); // fond blanc (JPEG sans transparence)
                await page.render({ canvasContext: ctx, viewport: vp }).promise;
                const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.88));
                const pf = new File([blob], 'plan_p' + i + '.jpg', { type: 'image/jpeg' }); pf.vtbPageMm = Math.max(base.width, base.height) * 25.4 / 72; out.push(pf);
                cv.width = cv.height = 0;
            }
            return { files: out, total: pdf.numPages };
        }
        async function importPlan(event) {
            const picked = Array.from(event.target.files || []);
            event.target.value = '';
            if (!picked.length) return;
            let added = 0;
            for (let n = 0; n < picked.length; n++) {
                const file = picked[n];
                const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
                const baseName = file.name.replace(/\.[^.]+$/, '').trim();
                let files = [file], total = 1;
                if (isPdf) {
                    showToast('Lecture du PDF ' + (picked.length > 1 ? (n + 1) + '/' + picked.length : '') + '…');
                    try { ({ files, total } = await pdfToImageFiles(file)); }
                    catch (err) { console.error(err); showToast('PDF illisible (' + file.name + ') : ' + err.message, 'error'); continue; }
                }
                for (let i = 0; i < files.length; i++) {
                    const res = await storePhotoFile(files[i], 2000, 0.78);
                    if (!res) continue;
                    // image (data URL) reste en mémoire pour le canvas ; seul imageId est persisté dans l'inspection
                    const image = await blobToDataURL(res.blob);
                    const name = (baseName || 'Plan ' + (plansData.length + 1)) + (isPdf && total > 1 ? ' — p.' + (i + 1) : '');
                    plansData.push({ id: 'plan' + Date.now() + '_' + n + '_' + i, name, imageId: res.id, image, annotations: [], pageMm: files[i].vtbPageMm || null });
                    logAction('import_plan', null, name);
                    currentPlanIndex = plansData.length - 1;
                    added++;
                }
                if (isPdf && total > files.length) showToast('PDF de ' + total + ' pages : les ' + files.length + ' premières importées.');
            }
            if (!added) return;
            saveDataDebounced(true);
            renderPlansUI();
            checkFilledSections();
            if (added > 1) showToast(added + ' plans importés.', 'success');
        }

        async function renameCurrentPlan() {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const v = await uiPrompt('Nom du plan :', { value: plan.name, maxLength: 80, okLabel: 'Renommer' });
            if (v == null) return;
            const name = v.trim();
            if (!name || name === plan.name) return;
            logAction('renommage', null, 'Plan : ' + plan.name + ' → ' + name);
            plan.name = name;
            saveDataDebounced(true);
            renderPlansUI();
        }

        async function deleteCurrentPlan() {
            if (currentPlanIndex < 0) return;
            if (!(await uiConfirm('Supprimer ce plan et toutes ses annotations ?', { okLabel: 'Supprimer', danger: true }))) return;
            const removedPlan = plansData.splice(currentPlanIndex, 1)[0];
            currentPlanIndex = plansData.length > 0 ? 0 : -1;
            saveDataDebounced(true);
            if (removedPlan && removedPlan.imageId) deletePhoto(removedPlan.imageId);
            renderPlansUI();
            checkFilledSections();
        }

        // --- Outils / couleurs ---
        function setPlanTool(tool) {
            planTool = tool;
            if (tool !== 'room') pendingRoomMarkerId = null;
            document.querySelectorAll('.plan-tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
        }
        function setPlanColor(color, el) {
            planColor = color;
            document.querySelectorAll('.plan-color-swatch').forEach(s => s.classList.remove('active'));
            el.classList.add('active');
        }

        // --- Canvas : init, taille, vue (pan/zoom) ---
        function initPlanCanvasEvents() {
            planCanvas = document.getElementById('planCanvas');
            if (!planCanvas) return;
            planCtx = planCanvas.getContext('2d');
            // Force le comportement tactile du canvas sur Safari iOS et Chrome Android.
            planCanvas.style.touchAction = 'none';
            planCanvas.style.webkitUserSelect = 'none';
            trkInitUI();
            planCanvas.addEventListener('pointerdown', onPlanPointerDown, { passive: false });
            planCanvas.addEventListener('pointermove', onPlanPointerMove, { passive: false });
            planCanvas.addEventListener('pointerup', onPlanPointerUp, { passive: false });
            planCanvas.addEventListener('pointercancel', onPlanPointerUp, { passive: false });
            planCanvas.addEventListener('lostpointercapture', e => { planPointers.delete(e.pointerId); if (planPointers.size < 2) { planPinchStartDist = null; planPinch = null; } });
            planCanvas.addEventListener('wheel', onPlanWheel, { passive: false });
            const widthRange = document.getElementById('planWidthRange');
            if (widthRange) widthRange.addEventListener('input', () => redrawPlan());
            window.addEventListener('resize', () => { if (currentStep === 2) { resizePlanCanvasToContainer(); redrawPlan(); } });
        }

        function resizePlanCanvasToContainer() {
            if (!planCanvas) planCanvas = document.getElementById('planCanvas');
            if (!planCanvas) return;
            const rect = planCanvas.getBoundingClientRect();
            const d = planDpr();
            if (rect.width > 0 && planCanvas.width !== Math.round(rect.width * d)) planCanvas.width = Math.round(rect.width * d);
            if (rect.height > 0 && planCanvas.height !== Math.round(rect.height * d)) planCanvas.height = Math.round(rect.height * d);
            if (!planCtx) planCtx = planCanvas.getContext('2d');
        }

        function loadPlanCanvas() {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            planImageEl = new Image();
            planImageEl.onload = () => planResetView();
            planImageEl.src = plan.image;
        }

        function planViewSnapshot() { // mémorise la zone affichée (centre + zoom relatif) pour la retrouver après un ré-affichage
            if (!planCanvas || !planImageEl || !planImageEl.naturalWidth || !planView.scale) return null;
            const cw = planCanvas.width / planDpr(), ch = planCanvas.height / planDpr();
            const fit = Math.min(cw / planImageEl.naturalWidth, ch / planImageEl.naturalHeight) * 0.95;
            return { id: currentPlanIndex, t: Date.now(), cx: (cw / 2 - planView.offsetX) / planView.scale, cy: (ch / 2 - planView.offsetY) / planView.scale, z: planView.scale / fit };
        }
        function planResetView() {
            resizePlanCanvasToContainer();
            if (planImageEl && planImageEl.naturalWidth) {
                const cw = planCanvas.width / planDpr(), ch = planCanvas.height / planDpr();
                const scaleX = cw / planImageEl.naturalWidth;
                const scaleY = ch / planImageEl.naturalHeight;
                planView.scale = Math.min(scaleX, scaleY) * 0.95;
                planView.offsetX = (cw - planImageEl.naturalWidth * planView.scale) / 2;
                planView.offsetY = (ch - planImageEl.naturalHeight * planView.scale) / 2;
                planMinScale = planView.scale * 0.5; planMaxScale = Math.max(6, planView.scale * 12);
                const kp = window.__planKeep; window.__planKeep = null;
                if (kp && kp.id === currentPlanIndex && Date.now() - kp.t < 2500) { // même plan, ré-affiché : on garde la zone et le niveau de zoom
                    const fit0 = planView.scale; planView.scale = Math.min(planMaxScale, Math.max(planMinScale, fit0 * kp.z));
                    planView.offsetX = cw / 2 - kp.cx * planView.scale; planView.offsetY = ch / 2 - kp.cy * planView.scale;
                }
            } else {
                planView = { scale: 1, offsetX: 0, offsetY: 0 };
            }
            redrawPlan();
        }

        function toWorld(px, py) {
            return { x: (px - planView.offsetX) / planView.scale, y: (py - planView.offsetY) / planView.scale };
        }

        function zoomAtPoint(factor, px, py) {
            const before = toWorld(px, py);
            planView.scale = Math.min(planMaxScale, Math.max(planMinScale, planView.scale * factor));
            planView.offsetX = px - before.x * planView.scale;
            planView.offsetY = py - before.y * planView.scale;
            redrawPlan();
        }
        function planZoom(factor) { if (planCanvas) zoomAtPoint(factor, planCanvas.width / planDpr() / 2, planCanvas.height / planDpr() / 2); }

        function onPlanWheel(e) {
            e.preventDefault();
            const rect = planCanvas.getBoundingClientRect();
            zoomAtPoint(e.deltaY < 0 ? 1.1 : 0.9, e.clientX - rect.left, e.clientY - rect.top);
        }

        // --- Interactions pointer (souris + tactile unifiés, gère aussi le pincement 2 doigts) ---
        // --- Détection de collision pour l'outil Supprimer (tolérance adaptée au doigt) ---
        function distToSegment(px, py, x1, y1, x2, y2) {
            const dx = x2 - x1, dy = y2 - y1;
            const lenSq = dx * dx + dy * dy;
            let t = lenSq ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
            t = Math.max(0, Math.min(1, t));
            return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
        }

        function hitTestAnnotation(wx, wy) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return null;
            const tol = 16 / planView.scale; // ~16px à l'écran quel que soit le zoom
            const list = plan.annotations;
            for (let i = list.length - 1; i >= 0; i--) { // top-most en premier
                const a = list[i];
                if (a.type === 'marker') {
                    if (Math.hypot(wx - a.x, wy - a.y) <= Math.max(tol, 14 / planView.scale)) return a.id;
                } else if (a.type === 'line' || a.type === 'arrow') {
                    if (distToSegment(wx, wy, a.x1, a.y1, a.x2, a.y2) <= tol) return a.id;
                } else if (a.type === 'rect' || a.type === 'circle') {
                    const minX = Math.min(a.x1, a.x2), maxX = Math.max(a.x1, a.x2);
                    const minY = Math.min(a.y1, a.y2), maxY = Math.max(a.y1, a.y2);
                    const inside = wx >= minX && wx <= maxX && wy >= minY && wy <= maxY;
                    const nearEdge =
                        (wx >= minX - tol && wx <= maxX + tol && (Math.abs(wy - minY) <= tol || Math.abs(wy - maxY) <= tol)) ||
                        (wy >= minY - tol && wy <= maxY + tol && (Math.abs(wx - minX) <= tol || Math.abs(wx - maxX) <= tol));
                    if (inside || nearEdge) return a.id;
                } else if (a.type === 'pencil' && a.points && a.points.length > 1) {
                    for (let j = 0; j < a.points.length - 1; j++) {
                        if (distToSegment(wx, wy, a.points[j].x, a.points[j].y, a.points[j + 1].x, a.points[j + 1].y) <= tol) return a.id;
                    }
                } else if (a.type === 'text') {
                    const fontSize = (14 + (a.width || 3) * 2) / planView.scale;
                    const approxW = (a.text ? a.text.length : 1) * fontSize * 0.55;
                    const approxH = fontSize * 1.2;
                    if (wx >= a.x - tol && wx <= a.x + approxW + tol && wy >= a.y - approxH - tol && wy <= a.y + tol) return a.id;
                }
            }
            return null;
        }

        async function onPlanPointerDown(e) {
            // Empêche le navigateur de transformer le geste en défilement/zoom de page.
            if (e.cancelable) e.preventDefault();
            if (e.isPrimary) { planPointers.clear(); planPinchStartDist = null; planPinch = null; } // un 1er doigt = plus aucun autre doigt actif (évite un « pincement » fantôme qui bloque zoom et déplacement)
            // La capture n'est pas disponible ou peut échouer sur certaines versions de WebKit.
            // Elle ne doit jamais interrompre le traitement du toucher.
            try { if (planCanvas.setPointerCapture) planCanvas.setPointerCapture(e.pointerId); } catch (err) { /* capture facultative */ }
            const rect = planCanvas.getBoundingClientRect();
            const px = e.clientX - rect.left, py = e.clientY - rect.top;
            planPointers.set(e.pointerId, { x: px, y: py });

            if (planPointers.size === 2) {
                const pts = Array.from(planPointers.values());
                planPinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                planPinchStartScale = planView.scale;
                const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
                planPinch = { world: toWorld(mx, my) }; // point du plan sous les doigts : il y reste (zoom + déplacement à 2 doigts)
                planDrawingAnnot = null; planTap = null; planDragStart = null; planMoving = null;
                return;
            }

            const world = toWorld(px, py);
            const widthEl = document.getElementById('planWidthRange');
            const w = widthEl ? +widthEl.value : 3;

            if (planTool === 'move') { // touche un dessin et glisse pour le déplacer ; sur le vide, déplace la vue
                const hit = hitTestAnnotation(world.x, world.y);
                if (hit) { planMoving = { id: hit, lx: world.x, ly: world.y, moved: false }; return; }
                planDragStart = { px, py, ox: planView.offsetX, oy: planView.offsetY }; return;
            }
            if (planTool === 'pan') { planDragStart = { px, py, ox: planView.offsetX, oy: planView.offsetY }; return; }
            // Marqueur / texte / suppression : l'action part au RELÂCHEMENT d'un simple toucher (pas d'un glissement
            // ni d'un pincement) ; un glissement à un doigt déplace le plan.
            if (['delete', 'marker', 'room', 'text', 'trk'].includes(planTool)) {
                planTap = { id: e.pointerId, px, py, ox: planView.offsetX, oy: planView.offsetY, moved: false, tool: planTool, w };
                return;
            }
            if (['line', 'rect', 'arrow', 'circle'].includes(planTool)) {
                planDrawingAnnot = { id: 'a' + Date.now(), type: planTool, color: planColor, width: w, x1: world.x, y1: world.y, x2: world.x, y2: world.y };
                return;
            }
            if (planTool === 'pencil') {
                planDrawingAnnot = { id: 'a' + Date.now(), type: 'pencil', color: planColor, width: w, points: [{ x: world.x, y: world.y }] };
            }
        }

        function onPlanPointerMove(e) {
            if (e.cancelable) e.preventDefault();
            if (!planPointers.has(e.pointerId)) return;
            const rect = planCanvas.getBoundingClientRect();
            const px = e.clientX - rect.left, py = e.clientY - rect.top;
            planPointers.set(e.pointerId, { x: px, y: py });

            if (planPointers.size === 2) {
                const pts = Array.from(planPointers.values());
                const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                if (planPinchStartDist && planPinch) {
                    planView.scale = Math.min(planMaxScale, Math.max(planMinScale, planPinchStartScale * (dist / planPinchStartDist)));
                    const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
                    planView.offsetX = mx - planPinch.world.x * planView.scale;
                    planView.offsetY = my - planPinch.world.y * planView.scale;
                }
                redrawPlan();
                return;
            }

            if (planTap && planTap.id === e.pointerId) {
                if (planTap.moved || Math.hypot(px - planTap.px, py - planTap.py) > 10) {
                    planTap.moved = true;
                    planView.offsetX = planTap.ox + (px - planTap.px);
                    planView.offsetY = planTap.oy + (py - planTap.py);
                    redrawPlan();
                }
                return;
            }

            if (planMoving) {
                const plan = plansData[currentPlanIndex], a = plan && plan.annotations.find(x => x.id === planMoving.id);
                if (a) {
                    const w = toWorld(px, py), dx = w.x - planMoving.lx, dy = w.y - planMoving.ly;
                    planMoving.lx = w.x; planMoving.ly = w.y; planMoving.moved = true;
                    if (a.type === 'pencil') a.points.forEach(p => { p.x += dx; p.y += dy; });
                    else if (a.x1 != null) { a.x1 += dx; a.x2 += dx; a.y1 += dy; a.y2 += dy; }
                    else { a.x += dx; a.y += dy; }
                    redrawPlan();
                }
                return;
            }

            if ((planTool === 'pan' || planTool === 'move') && planDragStart) {
                planView.offsetX = planDragStart.ox + (px - planDragStart.px);
                planView.offsetY = planDragStart.oy + (py - planDragStart.py);
                redrawPlan();
                return;
            }

            if (planDrawingAnnot) {
                const world = toWorld(px, py);
                if (planDrawingAnnot.type === 'pencil') planDrawingAnnot.points.push({ x: world.x, y: world.y });
                else { planDrawingAnnot.x2 = world.x; planDrawingAnnot.y2 = world.y; }
                redrawPlan();
            }
        }

        async function onPlanPointerUp(e) {
            planPointers.delete(e.pointerId);
            if (planPointers.size < 2) { planPinchStartDist = null; planPinch = null; }
            planDragStart = null;
            if (planMoving) {
                const m = planMoving; planMoving = null;
                if (m.moved) { const p = plansData[currentPlanIndex]; if (p) logAction('deplacement_dessin', null, p.name); saveDataDebounced(true); renderAnnotationList(); }
                return;
            }
            if (planTap && planTap.id === e.pointerId) {
                const t = planTap; planTap = null;
                if (!t.moved && e.type === 'pointerup') {
                    const world = toWorld(t.px, t.py);
                    if (t.tool === 'trk') trkTap(world.x, world.y);
                    else if (t.tool === 'marker') addMarkerAt(world.x, world.y);
                    else if (t.tool === 'room') addRoomMarkerAt(world.x, world.y);
                    else if (t.tool === 'delete') {
                        const hitId = hitTestAnnotation(world.x, world.y);
                        if (hitId) { deleteAnnotation(hitId); showToast('Élément supprimé'); }
                    } else if (t.tool === 'text') {
                        const txt = await uiPrompt('Texte à afficher sur le plan :', { placeholder: 'Ex. : fissure, infiltration…', maxLength: 120, okLabel: 'Poser' });
                        if (txt && txt.trim()) addTextAt(world.x, world.y, txt.trim(), t.w);
                    }
                }
                return;
            }
            if (planDrawingAnnot) {
                const plan = plansData[currentPlanIndex];
                if (plan) {
                    plan.annotations.push(planDrawingAnnot);
                    saveDataDebounced(true);
                    renderAnnotationList();
                }
                planDrawingAnnot = null;
                redrawPlan();
            }
        }

        // Choix d'un local puis placement de son repère sur le plan.
        function chooseRoomForPlanMarker(rooms) {
            return new Promise(resolve => {
                const bd = document.createElement('div');
                bd.className = 'ui-bd';
                const sh = document.createElement('div');
                sh.className = 'ui-sheet';
                sh.setAttribute('role', 'dialog');
                sh.setAttribute('aria-modal', 'true');
                const title = document.createElement('div');
                title.className = 'ui-title';
                title.textContent = 'Identifier un local sur le plan';
                const msg = document.createElement('div');
                msg.className = 'ui-msg';
                msg.textContent = 'Choisissez le local à repérer. Vous pourrez ensuite toucher son emplacement sur le plan.';
                const select = document.createElement('select');
                select.className = 'ui-in';
                select.style.width = '100%';
                rooms.forEach(room => {
                    const opt = document.createElement('option');
                    opt.value = room.id;
                    opt.textContent = room.path;
                    select.appendChild(opt);
                });
                const btns = document.createElement('div');
                btns.className = 'ui-btns';
                const cancel = document.createElement('button');
                cancel.type = 'button'; cancel.className = 'ui-btn ui-cancel'; cancel.textContent = 'Annuler';
                const ok = document.createElement('button');
                ok.type = 'button'; ok.className = 'ui-btn ui-ok'; ok.textContent = 'Choisir';
                let done = false;
                const finish = value => {
                    if (done) return;
                    done = true;
                    document.removeEventListener('keydown', onKey, true);
                    bd.classList.remove('open');
                    setTimeout(() => bd.remove(), 200);
                    resolve(value);
                };
                const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); finish(null); } };
                cancel.onclick = () => finish(null);
                ok.onclick = () => finish(select.value || null);
                bd.addEventListener('click', e => { if (e.target === bd) finish(null); });
                document.addEventListener('keydown', onKey, true);
                btns.append(cancel, ok);
                sh.append(title, msg, select, btns);
                bd.appendChild(sh);
                document.body.appendChild(bd);
                requestAnimationFrame(() => bd.classList.add('open'));
                setTimeout(() => select.focus({ preventScroll: true }), 100);
            });
        }

        async function startRoomMarker() {
            const plan = plansData[currentPlanIndex];
            if (!plan) { showToast("Importez d'abord un plan.", 'error'); return; }
            const rooms = [];
            const walk = (node, path) => {
                if (!node) return;
                const nextPath = node.id === 'root' ? path : path.concat(node.label || 'Sans nom');
                const children = node.children || [];
                if (node.id !== 'root' && node.type !== 'batiment' && children.length === 0) {
                    rooms.push({ id: node.id, path: nextPath.join(' › ') });
                }
                children.forEach(child => walk(child, nextPath));
            };
            walk(structureTree || defaultTree(), []);
            if (!rooms.length) { showToast("Créez d'abord les niveaux et les locaux dans l'étape 3.", 'error'); return; }
            const selectedId = await chooseRoomForPlanMarker(rooms);
            if (!selectedId) return;
            pendingRoomMarkerId = selectedId;
            setPlanTool('room');
            showToast('Touchez le plan à l’emplacement de « ' + ((findNode(selectedId) || {}).label || 'ce local') + ' ».');
        }

        function markerGroup(a) {
            const c = String(a && a.color || '').toUpperCase();
            return (c === '#2B47D0' || c === '#3553CF') ? 'blue' : c;
        }
        function renumberMarkerGroups(plan) {
            const counts = new Map();
            (plan.annotations || []).forEach(a => { if (a.type !== 'marker') return; const g = markerGroup(a); const n = (counts.get(g) || 0) + 1; counts.set(g, n); a.num = n; });
        }
        function nextMarkerNum(plan, color) {
            // Normalise all existing markers before computing the next number,
            // so stale/duplicate numbers never propagate after edits or imports.
            renumberMarkerGroups(plan);
            const group = markerGroup({ color });
            return (plan.annotations || []).filter(a => a.type === 'marker' && markerGroup(a) === group).length + 1;
        }
        function addRoomMarkerAt(x, y) {
            const plan = plansData[currentPlanIndex];
            const node = pendingRoomMarkerId && findNode(pendingRoomMarkerId);
            if (!plan || !node) {
                pendingRoomMarkerId = null;
                setPlanTool('pan');
                showToast("Le local sélectionné n'existe plus. Recommencez.", 'error');
                return;
            }
            const num = nextMarkerNum(plan, '#3553CF');
            plan.annotations.push({
                id: 'a' + Date.now(), type: 'marker', markerKind: 'room',
                color: '#3553CF', x, y, num, link: 'Local : ' + node.label,
                nodeId: node.id, roomLabel: node.label
            });
            renumberMarkerGroups(plan);
            logAction('marqueur_local_plan', node.id, plan.name + ' — ' + node.label);
            pendingRoomMarkerId = null;
            setPlanTool('pan');
            saveDataDebounced(true);
            redrawPlan();
            renderAnnotationList();
            showToast('Repère ajouté pour « ' + node.label + ' ».');
        }

        function addMarkerAt(x, y) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const num = nextMarkerNum(plan, planColor);
            plan.annotations.push({ id: 'a' + Date.now(), type: 'marker', color: planColor, x, y, num, link: '' });
            renumberMarkerGroups(plan);
            logAction('marqueur_plan', null, plan.name + ' — marqueur ' + num);
            saveDataDebounced(true);
            redrawPlan();
            renderAnnotationList();
        }
        function addTextAt(x, y, text, width) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            plan.annotations.push({ id: 'a' + Date.now(), type: 'text', color: planColor, x, y, text, width });
            saveDataDebounced(true);
            redrawPlan();
        }

        // ================= SUIVI DE POSITION (« bonhomme ») — sans GPS =================
        // Position estimée avec les capteurs du téléphone (détection des pas + boussole) à partir d'un point de départ
        // posé sur le plan. Aucune géolocalisation. Précision limitée en intérieur (boussole perturbée, dérive) :
        // le halo grandit avec la distance parcourue et on peut recaler à tout moment (🎯).
        // Échelle du plan : plan.mpp = mètres par pixel de l'image (réglée une fois via 📏, enregistrée avec le plan).
        let TRK_STEP_M = 0.65; const TRK_TH = 1.1;
        try { const sv = parseFloat(localStorage.getItem('vtb_step_m')); if (sv >= 0.45 && sv <= 1.0) TRK_STEP_M = sv; } catch (e) { /* valeur par défaut */ }
        // Auto-étalonnage : à chaque recalage, la distance réellement parcourue (touchée sur le plan) corrige la longueur du pas.
        function trkLearnStride(x, y, plan) {
            if (!trk.seg0 || !plan.mpp || (trk.n || 0) < 8) return '';
            const est = Math.hypot(trk.x - trk.seg0.x, trk.y - trk.seg0.y) * plan.mpp, act = Math.hypot(x - trk.seg0.x, y - trk.seg0.y) * plan.mpp;
            if (est < 6) return '';
            const ratio = Math.min(1.6, Math.max(0.6, act / est));
            const next = Math.min(1.0, Math.max(0.45, TRK_STEP_M * (1 + 0.5 * (ratio - 1))));
            if (Math.abs(next - TRK_STEP_M) < 0.01) return '';
            TRK_STEP_M = next; try { localStorage.setItem('vtb_step_m', next.toFixed(3)); } catch (e) { /* non mémorisé */ }
            return ' Pas ajusté : ' + next.toFixed(2).replace('.', ',') + ' m.';
        }
        const trk = { phase: 'off', planId: null, x: 0, y: 0, phi: 0, H: null, hs: null, dist: 0, g: 9.81, d: 0, armed: false, lastStep: 0, steps: [], p1: null, p2: null, sens: false, prevOn: false, raf: 0, wl: null };

        function trkCompass(alpha, beta, gamma) { // cap (0 = nord, sens horaire) de la direction de marche
            const r = Math.PI / 180, bt = beta || 0, a = alpha * r, b = bt * r, g = (gamma || 0) * r;
            const sa = Math.sin(a), ca = Math.cos(a), sb = Math.sin(b), cb = Math.cos(b), sg = Math.sin(g), cg = Math.cos(g);
            const tE = -cb * sa, tN = ca * cb;                                       // haut de l'écran, projeté à l'horizontale
            const bE = -(ca * sg + cg * sa * sb), bN = -(sa * sg - ca * cg * sb);    // dos du téléphone, projeté à l'horizontale
            const t = Math.hypot(tE, tN), k = Math.hypot(bE, bN);
            const x = Math.min(1, Math.max(0, (bt - 25) / 30)), w = x * x * (3 - 2 * x); // 0 à plat, 1 vers la verticale : pas de bascule brutale
            const ux = (t > 0.05 ? (1 - w) * tE / t : 0) + (k > 0.05 ? w * bE / k : 0);
            const uy = (t > 0.05 ? (1 - w) * tN / t : 0) + (k > 0.05 ? w * bN / k : 0);
            if (!ux && !uy) return (360 - alpha) % 360;
            return (Math.atan2(ux, uy) * 180 / Math.PI + 360) % 360;
        }
        function trkOnOri(e) {
            let H = null;
            if (typeof e.webkitCompassHeading === 'number') H = e.webkitCompassHeading;                  // iOS
            else if ((e.type === 'deviceorientationabsolute' || e.absolute === true) && e.alpha != null) H = trkCompass(e.alpha, e.beta, e.gamma); // Android
            if (H == null || isNaN(H)) return;
            const r = H * Math.PI / 180, sn = Math.sin(r), cs = Math.cos(r);
            if (!trk.hs) trk.hs = { s: sn, c: cs }; else { trk.hs.s += 0.25 * (sn - trk.hs.s); trk.hs.c += 0.25 * (cs - trk.hs.c); } // lissage circulaire
            trk.H = (Math.atan2(trk.hs.s, trk.hs.c) * 180 / Math.PI + 360) % 360;
        }
        function trkOnMotion(e) {
            if (!trk.sens) return;
            const a = e.accelerationIncludingGravity; if (!a || a.x == null) return;
            const m = Math.hypot(a.x, a.y, a.z);
            trk.g += 0.03 * (m - trk.g);                 // estimation lente de la pesanteur
            trk.d = 0.55 * trk.d + 0.45 * (m - trk.g);   // accélération « dynamique » lissée
            const rr = e.rotationRate; if (rr && rr.alpha != null) trk.rot = Math.max(Math.hypot(rr.alpha, rr.beta, rr.gamma), 0.85 * (trk.rot || 0)); // vitesse de rotation (°/s) : montée immédiate, retombée lente
            const now = performance.now();
            if (!trk.armed && (trk.rot || 0) < 160 && trk.d > TRK_TH && now - trk.lastStep > 320) { trk.armed = true; trk.lastStep = now; trkStep(now); } // pas de pas « fantômes » pendant un demi-tour (rotation > 160 °/s)
            else if (trk.armed && trk.d < TRK_TH * 0.3) trk.armed = false;
        }
        function trkStep(now) {
            if (trk.phase !== 'on') return;
            const fresh = !trk.lastStepAt || now - trk.lastStepAt > 1600; trk.lastStepAt = now;
            trk.steps = trk.steps.filter(t => now - t < 1600); trk.steps.push(now);
            trk.burst = fresh ? 1 : (trk.burst || 0) + 1;
            if (trk.steps.length < 2) return; // il faut une marche régulière (évite de bouger quand on manipule le téléphone)
            if (trk.burst < 3) return;        // après un arrêt : le cap met ~1 s à se stabiliser, on attend le 3e pas
            const k = trk.burst === 3 ? 2 : 1; // au 3e pas on pose les 2 pas retenus, avec le cap désormais stable
            const plan = plansData[currentPlanIndex];
            if (!plan || plan.id !== trk.planId || !plan.mpp || trk.H == null) return;
            const A = (trk.H - 90 + trk.phi) * Math.PI / 180, L = k * TRK_STEP_M / plan.mpp;
            trk.x += Math.cos(A) * L; trk.y += Math.sin(A) * L; trk.dist += k * TRK_STEP_M; trk.n = (trk.n || 0) + k;
            if (planImageEl && planImageEl.naturalWidth) { trk.x = Math.min(planImageEl.naturalWidth, Math.max(0, trk.x)); trk.y = Math.min(planImageEl.naturalHeight, Math.max(0, trk.y)); }
            trkFollow(); trkRedrawSoon(); trkRefreshUI();
        }
        function trkRedrawSoon() { if (trk.raf) return; trk.raf = requestAnimationFrame(() => { trk.raf = 0; redrawPlan(); }); }
        function trkFollow() { // garde le bonhomme à l'écran
            if (!planCanvas) return;
            const d = planDpr(), cw = planCanvas.width / d, ch = planCanvas.height / d;
            const sx = trk.x * planView.scale + planView.offsetX, sy = trk.y * planView.scale + planView.offsetY, m = 50;
            if (sx < m || sx > cw - m || sy < m || sy > ch - m) { planView.offsetX = cw / 2 - trk.x * planView.scale; planView.offsetY = ch / 2 - trk.y * planView.scale; }
        }
        async function trkStartSensors() { // à appeler directement depuis un toucher (iOS exige un geste de l'utilisateur)
            try {
                const D = window.DeviceOrientationEvent, M = window.DeviceMotionEvent;
                if (!D || !M) { showToast('Capteurs de mouvement indisponibles sur cet appareil.', 'error'); return false; }
                const asks = [];
                if (typeof D.requestPermission === 'function') asks.push(D.requestPermission());
                if (typeof M.requestPermission === 'function') asks.push(M.requestPermission());
                if (asks.length) { const r = await Promise.all(asks); if (r.some(x => x !== 'granted')) { showToast("Accès aux capteurs refusé : autorisez-le dans les réglages du navigateur.", 'error'); return false; } }
            } catch (err) { showToast('Capteurs indisponibles : ' + err.message, 'error'); return false; }
            window.addEventListener('deviceorientationabsolute', trkOnOri, true);
            window.addEventListener('deviceorientation', trkOnOri, true);
            window.addEventListener('devicemotion', trkOnMotion, true);
            trk.sens = true; trk.H = null; trk.hs = null; trk.steps = []; trk.g = 9.81; trk.d = 0; trk.armed = false;
            try { if (navigator.wakeLock) trk.wl = await navigator.wakeLock.request('screen'); } catch (err) { /* facultatif : écran maintenu allumé */ }
            return true;
        }
        function trkStop() {
            window.removeEventListener('deviceorientationabsolute', trkOnOri, true);
            window.removeEventListener('deviceorientation', trkOnOri, true);
            window.removeEventListener('devicemotion', trkOnMotion, true);
            try { if (trk.wl) trk.wl.release(); } catch (err) { /* ignoré */ }
            trk.pend = null; trkCollapse(); trk.wl = null; trk.sens = false; trk.phase = 'off'; trk.prevOn = false; trk.p1 = trk.p2 = null;
            if (planTool === 'trk') setPlanTool('pan');
            trkRefreshUI(); if (typeof redrawPlan === 'function') redrawPlan();
        }
        function trkExpand() { // visite guidée : le plan passe en grand le temps de toucher un point, puis se replie
            const f = document.getElementById('gvFoot'), host = document.getElementById('gvFootHost'), panel = document.getElementById('planPanel');
            if (f && host && panel && panel.parentNode === host && !f.classList.contains('edit') && typeof gv !== 'undefined' && gv.plansEdit) { gv.plansEdit(); trk.autoExp = true; }
        }
        function trkCollapse() {
            if (!trk.autoExp) return; trk.autoExp = false;
            const f = document.getElementById('gvFoot');
            if (f && f.classList.contains('edit') && typeof gv !== 'undefined' && gv.plansEdit) gv.plansEdit();
        }
        function trkBeginScale() { trk.pend = null; trkExpand(); trk.phase = 'scale1'; trk.p1 = trk.p2 = null; setPlanTool('trk'); trkRefreshUI(); redrawPlan(); }
        function trkBeginPos(keep) { trk.pend = null; trk.keepDir = keep === true && trk.phase === 'on' && trk.H != null; trk.prevOn = trk.phase === 'on'; trkExpand(); trk.phase = 'pos'; setPlanTool('trk'); trkRefreshUI(); }
        function trkCancelStep() { trk.pend = null; trk.keepDir = false; trk.presetM = null; trkCollapse(); trk.phase = (trk.prevOn && trk.sens) ? 'on' : 'off'; trk.p1 = trk.p2 = null; trk.prevOn = false; setPlanTool('pan'); trkRefreshUI(); redrawPlan(); }
        async function trkMain() {
            if (['scale1', 'scale2', 'pos', 'dir'].includes(trk.phase)) { trkCancelStep(); return; }
            const plan = plansData[currentPlanIndex];
            if (!plan) { showToast("Importez d'abord un plan.", 'error'); return; }
            if (!plan.mpp) { showToast("Réglez d'abord l'échelle du plan."); trkScaleSheet(); return; }
            if (!window.isSecureContext) { showToast('Le suivi nécessite une connexion sécurisée (HTTPS).', 'error'); return; }
            if (!trk.sens) { const ok = await trkStartSensors(); if (!ok) return; }
            trk.planId = plan.id; trkBeginPos(trk.phase === 'on');
        }
        function trkScaleBtn() {
            if (['scale1', 'scale2'].includes(trk.phase)) { trkCancelStep(); return; }
            if (!plansData[currentPlanIndex]) { showToast("Importez d'abord un plan.", 'error'); return; }
            trkScaleSheet();
        }
        function trkScaleSheet() {
            const plan = plansData[currentPlanIndex]; if (!plan) { showToast("Importez d'abord un plan.", 'error'); return; }
            const old = document.getElementById('trkSheet'); if (old) old.remove();
            const papers = [['A4', 297], ['A3', 420], ['A2', 594], ['A1', 841], ['A0', 1189]];
            let paper = plan.pageMm || null;
            const sheet = document.createElement('div'); sheet.id = 'trkSheet'; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-label', 'Échelle du plan');
            const render = () => {
                const near = paper ? papers.reduce((a, b) => Math.abs(b[1] - paper) < Math.abs(a[1] - paper) ? b : a) : null;
                sheet.innerHTML = '<div class="trk-sheet-box"><h3>Échelle du plan</h3>'
                    + (plan.mpp ? '<p class="trk-sheet-cur">✔ Réglée : 1 m ≈ ' + Math.round(1 / plan.mpp) + ' px</p>' : '')
                    + '<p>Échelle imprimée sur le plan</p>'
                    + (paper ? '' : '<small>Format du papier d\'origine ?</small><div class="trk-chips" data-k="paper">' + papers.map(q => '<button type="button" data-v="' + q[1] + '">' + q[0] + '</button>').join('') + '</div>')
                    + '<div class="trk-chips" data-k="scale">' + [50, 100, 200, 250, 500].map(n => '<button type="button" data-v="' + n + '"' + (paper ? '' : ' disabled') + '>1/' + n + '</button>').join('') + '</div>'
                    + (paper ? '<small>Format détecté : ' + near[0] + ' (PDF importé)</small>' : '')
                    + '<button type="button" class="trk-alt" data-k="door">🚪 Mesurer une porte (0,90 m)</button>'
                    + '<button type="button" class="trk-alt" data-k="measure">📏 Mesurer entre 2 points</button>'
                    + '<button type="button" class="trk-alt ghost" data-k="close">Fermer</button></div>';
            };
            render(); document.body.appendChild(sheet);
            sheet.addEventListener('click', e => {
                const b = e.target.closest('button');
                if (!b) { if (e.target === sheet) sheet.remove(); return; }
                const k = b.dataset.k || (b.parentNode.dataset && b.parentNode.dataset.k), v = +b.dataset.v;
                if (k === 'paper') { paper = v; render(); }
                else if (k === 'scale') {
                    const px = planImageEl && planImageEl.naturalWidth ? Math.max(planImageEl.naturalWidth, planImageEl.naturalHeight) : 0;
                    if (!px) { showToast('Plan pas encore chargé : réessayez.', 'error'); return; }
                    plan.mpp = v * (paper / 1000) / px; saveDataDebounced(true); sheet.remove();
                    showToast('Échelle 1/' + v + ' appliquée : vérifiez avec la règle en bas du plan.'); trkRefreshUI(); redrawPlan();
                }
                else if (k === 'door' || k === 'measure') { sheet.remove(); trk.prevOn = trk.phase === 'on'; trk.presetM = k === 'door' ? 0.9 : null; trkBeginScale(); }
                else sheet.remove();
            });
        }
        async function trkAskScale(plan, px) {
            let v; if (trk.presetM) { v = String(trk.presetM); trk.presetM = null; } else v = await uiPrompt('Distance réelle entre ces 2 points, en mètres :', { placeholder: 'Ex. : 12,5', maxLength: 8, okLabel: 'Valider' });
            const m = v == null ? NaN : parseFloat(String(v).replace(',', '.'));
            if (m > 0 && isFinite(m)) { plan.mpp = m / px; saveDataDebounced(true); showToast('Échelle réglée : 1 m ≈ ' + Math.round(1 / plan.mpp) + ' px du plan.'); }
            trk.p1 = trk.p2 = null; trk.phase = (trk.prevOn && trk.sens) ? 'on' : 'off'; trk.prevOn = false;
            trkCollapse(); setPlanTool('pan'); trkRefreshUI(); redrawPlan();
        }
        function trkTap(x, y) { // 1er temps : on pose (ou on déplace) un réticule ; rien n'est validé tant qu'on n'a pas touché « Valider »
            if (['scale1', 'scale2', 'pos', 'dir'].includes(trk.phase)) { trk.pend = { x, y }; trkRefreshUI(); redrawPlan(); return; }
            trkCommit(x, y);
        }
        function trkOk() { if (trk.pend) { const q = trk.pend; trkCommit(q.x, q.y); } }
        function trkCommit(x, y) {
            trk.pend = null;
            const plan = plansData[currentPlanIndex]; if (!plan) return;
            if (trk.phase === 'scale1') { trk.p1 = { x, y }; trk.phase = 'scale2'; }
            else if (trk.phase === 'scale2') {
                const px = Math.hypot(x - trk.p1.x, y - trk.p1.y);
                if (px < 8) { showToast('Points trop proches : choisissez-en un plus loin.', 'error'); return; }
                trk.p2 = { x, y }; trk.phase = 'scale3'; redrawPlan(); trkRefreshUI(); trkAskScale(plan, px); return;
            }
            else if (trk.phase === 'pos') {
                const learned = trk.keepDir ? trkLearnStride(x, y, plan) : '';
                trk.x = x; trk.y = y; trk.dist = 0; trk.planId = plan.id; trk.seg0 = { x, y }; trk.n = 0;
                if (trk.keepDir) { trk.phase = 'on'; trk.prevOn = false; trk.keepDir = false; trk.steps = []; setPlanTool('pan'); showToast('Position recalée.' + learned); trkCollapse(); }
                else trk.phase = 'dir';
            }
            else if (trk.phase === 'dir') {
                if (trk.H == null) { showToast("Boussole indisponible : bougez le téléphone puis recommencez (🎯).", 'error'); trkStop(); return; }
                if (Math.hypot(x - trk.x, y - trk.y) < 6) { showToast('Touchez un point plus loin, devant vous.', 'error'); return; }
                const A = Math.atan2(y - trk.y, x - trk.x) * 180 / Math.PI;
                trk.phi = A - (trk.H - 90); trk.phase = 'on'; trk.prevOn = false; trk.steps = [];
                trk.seg0 = { x: trk.x, y: trk.y }; trk.n = 0; setPlanTool('pan'); showToast('Suivi actif : marchez, le bonhomme vous suit.'); trkCollapse();
            }
            trkRefreshUI(); redrawPlan();
        }
        function trkDraw(ctx, sc, plan) {
            if (trk.pend && ['scale1', 'scale2', 'pos', 'dir'].includes(trk.phase)) { // réticule du point en attente de validation
                const q = trk.pend; ctx.save(); ctx.lineCap = 'round';
                if (trk.phase === 'dir' && trk.x != null) { ctx.setLineDash([8 / sc, 6 / sc]); ctx.strokeStyle = '#2B47D0'; ctx.lineWidth = 3 / sc; ctx.beginPath(); ctx.moveTo(trk.x, trk.y); ctx.lineTo(q.x, q.y); ctx.stroke(); ctx.setLineDash([]); }
                [['#fff', 6], ['#E5182E', 2.5]].forEach(([c, w]) => { ctx.strokeStyle = c; ctx.lineWidth = w / sc;
                    ctx.beginPath(); ctx.arc(q.x, q.y, 14 / sc, 0, Math.PI * 2); ctx.moveTo(q.x - 26 / sc, q.y); ctx.lineTo(q.x - 6 / sc, q.y); ctx.moveTo(q.x + 6 / sc, q.y); ctx.lineTo(q.x + 26 / sc, q.y);
                    ctx.moveTo(q.x, q.y - 26 / sc); ctx.lineTo(q.x, q.y - 6 / sc); ctx.moveTo(q.x, q.y + 6 / sc); ctx.lineTo(q.x, q.y + 26 / sc); ctx.stroke(); });
                ctx.restore();
            }
            if (plan && plan.mpp && planCanvas) { // règle : permet de vérifier l'échelle d'un coup d'œil
                const ch = planCanvas.height / planDpr(); let L = 1;
                for (const n of [1, 2, 5, 10, 20, 50, 100]) if (n / plan.mpp * sc <= 130) L = n;
                const wl = L / plan.mpp, x0 = (14 - planView.offsetX) / sc, y0 = (ch - 16 - planView.offsetY) / sc;
                ctx.save(); ctx.lineJoin = 'round'; ctx.font = 'bold ' + (12 / sc) + 'px sans-serif'; ctx.textBaseline = 'bottom';
                ctx.strokeStyle = '#fff'; ctx.lineWidth = 6 / sc; ctx.strokeText(L + ' m', x0 + 4 / sc, y0 - 4 / sc);
                ctx.beginPath(); ctx.moveTo(x0, y0 - 6 / sc); ctx.lineTo(x0, y0); ctx.lineTo(x0 + wl, y0); ctx.lineTo(x0 + wl, y0 - 6 / sc); ctx.stroke();
                ctx.strokeStyle = '#0F2233'; ctx.lineWidth = 2.5 / sc; ctx.stroke(); ctx.fillStyle = '#0F2233'; ctx.fillText(L + ' m', x0 + 4 / sc, y0 - 4 / sc);
                ctx.restore();
            }
            if (trk.p1 && (trk.phase === 'scale2' || trk.phase === 'scale3')) {
                ctx.save(); ctx.strokeStyle = '#FB394A'; ctx.fillStyle = '#FB394A'; ctx.lineWidth = 2 / sc;
                [trk.p1, trk.p2].filter(Boolean).forEach(q => { ctx.beginPath(); ctx.arc(q.x, q.y, 5 / sc, 0, 7); ctx.fill(); });
                if (trk.p2) { ctx.beginPath(); ctx.moveTo(trk.p1.x, trk.p1.y); ctx.lineTo(trk.p2.x, trk.p2.y); ctx.stroke(); }
                ctx.restore();
            }
            if (!plan || plan.id !== trk.planId) return;
            const shown = trk.phase === 'dir' || trk.phase === 'on' || (trk.phase === 'pos' && trk.prevOn);
            if (!shown) return;
            const r = 14 / sc;
            ctx.save();
            if (trk.phase === 'on' && plan.mpp) { // halo d'incertitude : ~8 % de la distance parcourue depuis le dernier recalage
                const u = 0.08 * trk.dist / plan.mpp;
                if (u > r) { ctx.beginPath(); ctx.arc(trk.x, trk.y, u, 0, 7); ctx.fillStyle = 'rgba(53,75,207,.10)'; ctx.fill(); ctx.setLineDash([6 / sc, 6 / sc]); ctx.lineWidth = 1.5 / sc; ctx.strokeStyle = 'rgba(53,75,207,.55)'; ctx.stroke(); ctx.setLineDash([]); }
            }
            if (trk.phase === 'on' && trk.H != null) { // cône : sens de marche
                const A = (trk.H - 90 + trk.phi) * Math.PI / 180;
                ctx.beginPath(); ctx.moveTo(trk.x, trk.y); ctx.arc(trk.x, trk.y, r * 2.8, A - 0.45, A + 0.45); ctx.closePath();
                ctx.fillStyle = 'rgba(53,75,207,.35)'; ctx.fill();
            }
            ctx.beginPath(); ctx.arc(trk.x, trk.y, r, 0, 7); ctx.fillStyle = '#3553CF'; ctx.fill();
            ctx.lineWidth = 3 / sc; ctx.strokeStyle = '#fff'; ctx.stroke();
            ctx.font = (17 / sc) + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
            ctx.fillText('🧍', trk.x, trk.y + 1 / sc);
            ctx.restore();
        }
        function trkPlaceAnomaly(nodeId, critName) { // appelé à l'enregistrement d'une anomalie (visite guidée)
            if (trk.phase !== 'on' || !trk.planId) return false;
            const plan = plansData.find(q => q.id === trk.planId); if (!plan) return false;
            const obs = collectAllObservations().find(o => o.nodeId === nodeId && o.critName === critName);
            const num = nextMarkerNum(plan, obs && obs.gravity === 'red' ? '#FB394A' : '#F5A623');
            plan.annotations.push({ id: 'a' + Date.now(), type: 'marker', color: obs && obs.gravity === 'red' ? '#FB394A' : '#F5A623', x: trk.x, y: trk.y, num, link: obs ? obs.label + ' : ' + obs.value : '', nodeId, critName });
            renumberMarkerGroups(plan);
            logAction('marqueur_plan', null, plan.name + ' — marqueur ' + num + ' (auto)');
            saveDataDebounced(true); trkRedrawSoon(); try { renderAnnotationList(); } catch (e) { /* liste absente */ }
            return true;
        }
        function trkInitUI() {
            const wrap = planCanvas && planCanvas.parentElement;
            if (!wrap || wrap.querySelector('.trk-ui')) return;
            wrap.style.position = 'relative';
            const ui = document.createElement('div');
            ui.className = 'trk-ui'; ui.style.cssText = 'position:absolute;top:8px;right:8px;display:flex;gap:6px;z-index:6';
            ['pointerdown', 'pointerup', 'pointermove', 'click'].forEach(ev => ui.addEventListener(ev, e => e.stopPropagation())); // ne déclenche ni dessin ni ouverture de l'édition
            ui.innerHTML = '<button type="button" class="trk-btn" id="trkBtnMain"></button><button type="button" class="trk-btn" id="trkBtnStop" title="Arrêter le suivi" aria-label="Arrêter le suivi">⏹</button><button type="button" class="trk-btn" id="trkBtnScale" title="Régler l\'échelle du plan" aria-label="Échelle du plan">📏</button>';
            const hint = document.createElement('div'); hint.className = 'trk-hint'; hint.id = 'trkHint'; hint.style.display = 'none';
            wrap.appendChild(ui); wrap.appendChild(hint);
            const capBtn = document.createElement('button'); capBtn.type = 'button'; capBtn.className = 'trk-btn'; capBtn.id = 'trkBtnDir'; capBtn.textContent = '🧭';
            capBtn.title = 'Recaler aussi le cap'; capBtn.setAttribute('aria-label', 'Recaler aussi le cap');
            capBtn.addEventListener('click', () => { if (trk.phase === 'on') trkBeginPos(false); });
            ui.insertBefore(capBtn, ui.querySelector('#trkBtnStop'));
            const pz = document.createElement('div'); pz.className = 'pz-ui';
            pz.innerHTML = '<button type="button" aria-label="Zoom avant">＋</button><button type="button" aria-label="Zoom arrière">－</button><button type="button" aria-label="Vue d\'ensemble du plan" title="Vue d\'ensemble">⤢</button>';
            ['pointerdown', 'pointerup', 'pointermove', 'click'].forEach(ev => pz.addEventListener(ev, e => e.stopPropagation()));
            const [zi, zo, zf] = pz.querySelectorAll('button');
            zi.onclick = () => planZoom(1.4); zo.onclick = () => planZoom(0.7); zf.onclick = () => { window.__planKeep = null; planResetView(); };
            wrap.appendChild(pz);
            const okBtn = document.createElement('button'); okBtn.type = 'button'; okBtn.className = 'trk-ok'; okBtn.id = 'trkBtnOk'; okBtn.textContent = '✓ Valider ce point'; okBtn.style.display = 'none';
            ['pointerdown', 'pointerup', 'pointermove'].forEach(ev => okBtn.addEventListener(ev, e => e.stopPropagation()));
            okBtn.addEventListener('click', e => { e.stopPropagation(); trkOk(); });
            wrap.appendChild(okBtn);
            ui.querySelector('#trkBtnMain').addEventListener('click', trkMain);
            ui.querySelector('#trkBtnStop').addEventListener('click', trkStop);
            ui.querySelector('#trkBtnScale').addEventListener('click', trkScaleBtn);
            trkRefreshUI();
        }
        function trkRefreshUI() {
            const main = document.getElementById('trkBtnMain'); if (!main) return;
            const waiting = ['scale1', 'scale2', 'scale3', 'pos', 'dir'].includes(trk.phase);
            main.textContent = waiting ? '✖ Annuler' : (trk.phase === 'on' ? '🎯 Recaler' : '🧍 Me placer');
            main.classList.toggle('on', trk.phase === 'on');
            document.getElementById('trkBtnStop').style.display = trk.sens ? '' : 'none';
            const cb = document.getElementById('trkBtnDir'); if (cb) cb.style.display = trk.phase === 'on' ? '' : 'none';
            const okb = document.getElementById('trkBtnOk'); if (okb) okb.style.display = (trk.pend && waiting) ? '' : 'none';
            const plan = plansData[currentPlanIndex], sc = document.getElementById('trkBtnScale');
            sc.classList.toggle('on', !!(plan && plan.mpp));
            const PENDMSG = '📍 Point posé : retouchez pour l\'ajuster (zoomez si besoin), puis ✓ Valider.';
            const T = {
                scale1: trk.pend ? PENDMSG : trk.presetM ? '🚪 Touchez un côté de la porte (largeur standard 0,90 m).' : "📏 Échelle : touchez un 1er point dont vous connaissez la distance (ex. bout d'un couloir).",
                scale2: trk.pend ? PENDMSG : trk.presetM ? '🚪 Touchez l\'autre côté de la porte.' : '📏 Touchez le 2e point.',
                scale3: '📏 Saisissez la distance réelle…',
                pos: trk.pend ? PENDMSG : trk.keepDir ? '🎯 Touchez l\'endroit où vous êtes (le cap est conservé).' : '🧍 Touchez l\'endroit où vous êtes.',
                dir: trk.pend ? PENDMSG : '🧭 Touchez un point DEVANT vous, dans le sens où vous allez marcher (téléphone tenu devant vous).',
                on: 'Suivi actif · imprécision ≈ ' + Math.max(1, Math.round(0.08 * trk.dist)) + ' m · 🎯 pour recaler.'
            };
            const hint = document.getElementById('trkHint');
            if (hint) { hint.style.display = T[trk.phase] ? '' : 'none'; hint.textContent = T[trk.phase] || ''; }
        }

        // --- Rendu du canvas ---
        function redrawPlan() {
            if (!planCanvas || !planCtx || currentPlanIndex < 0) return;
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const d = planDpr();
            planCtx.setTransform(d, 0, 0, d, 0, 0);
            planCtx.clearRect(0, 0, planCanvas.width / d, planCanvas.height / d);
            planCtx.fillStyle = '#dfe4e8';
            planCtx.fillRect(0, 0, planCanvas.width / d, planCanvas.height / d);

            planCtx.save();
            planCtx.translate(planView.offsetX, planView.offsetY);
            planCtx.scale(planView.scale, planView.scale);
            if (planImageEl && planImageEl.complete && planImageEl.naturalWidth) planCtx.drawImage(planImageEl, 0, 0);
            (plan.annotations || []).forEach(a => drawAnnotation(planCtx, a, planView.scale));
            if (planDrawingAnnot) drawAnnotation(planCtx, planDrawingAnnot, planView.scale);
            trkDraw(planCtx, planView.scale, plan);
            planCtx.restore();
        }

        // ctx + scale en paramètres : permet de réutiliser cette fonction pour le rendu
        // interactif (planCtx / planView.scale) ET pour le rendu hors-écran de l'export PDF (scale=1).
        function drawAnnotation(ctx, a, scale) {
            ctx.strokeStyle = a.color || '#FB394A';
            ctx.fillStyle = a.color || '#FB394A';
            ctx.lineWidth = (a.width || 3) / scale;
            ctx.lineCap = 'round';

            if (a.type === 'line') { ctx.beginPath(); ctx.moveTo(a.x1, a.y1); ctx.lineTo(a.x2, a.y2); ctx.stroke(); }
            else if (a.type === 'rect') { ctx.strokeRect(Math.min(a.x1, a.x2), Math.min(a.y1, a.y2), Math.abs(a.x2 - a.x1), Math.abs(a.y2 - a.y1)); }
            else if (a.type === 'circle') {
                const cx = (a.x1 + a.x2) / 2, cy = (a.y1 + a.y2) / 2;
                const rx = Math.abs(a.x2 - a.x1) / 2, ry = Math.abs(a.y2 - a.y1) / 2;
                ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();
            }
            else if (a.type === 'arrow') { drawArrow(ctx, a.x1, a.y1, a.x2, a.y2, scale); }
            else if (a.type === 'pencil' && a.points && a.points.length > 1) {
                ctx.beginPath(); ctx.moveTo(a.points[0].x, a.points[0].y);
                a.points.slice(1).forEach(p => ctx.lineTo(p.x, p.y));
                ctx.stroke();
            } else if (a.type === 'text') {
                ctx.font = `bold ${(14 + (a.width || 3) * 2) / scale}px Segoe UI`;
                ctx.fillText(a.text, a.x, a.y);
            } else if (a.type === 'marker') {
                const r = 14 / scale;
                ctx.beginPath(); ctx.arc(a.x, a.y, r, 0, Math.PI * 2); ctx.fill();
                ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 / scale; ctx.stroke();
                ctx.fillStyle = '#fff';
                ctx.font = `bold ${13 / scale}px Segoe UI`;
                ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText(a.num, a.x, a.y);
                ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
                // Petit repère si des photos sont liées à l'observation de ce marqueur.
                const linkedPhotoCount = (a.nodeId && a.critName && nodeData[a.nodeId] && nodeData[a.nodeId].critPhotos)
                    ? (nodeData[a.nodeId].critPhotos[a.critName] || []).length : 0;
                if (linkedPhotoCount > 0) {
                    const bx = a.x + r * 0.75, by = a.y - r * 0.75, br = 6 / scale;
                    ctx.beginPath(); ctx.arc(bx, by, br, 0, Math.PI * 2);
                    ctx.fillStyle = '#fff'; ctx.fill();
                    ctx.strokeStyle = a.color || '#071F32'; ctx.lineWidth = 1.5 / scale; ctx.stroke();
                    ctx.font = `${8 / scale}px Segoe UI`;
                    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                    ctx.fillStyle = a.color || '#071F32';
                    ctx.fillText('📷', bx, by);
                    ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
                }
            }
        }

        function drawArrow(ctx, x1, y1, x2, y2, scale) {
            const headLen = 10 / scale;
            const angle = Math.atan2(y2 - y1, x2 - x1);
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(x2, y2);
            ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
            ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
            ctx.closePath(); ctx.fill();
        }

        // ---------- ANNOTATION DIRECTE SUR PHOTO ----------
        // Même moteur de rendu/interaction que les plans (drawAnnotation, drawArrow, distToSegment,
        // pan/zoom, couleurs), dupliqué en petit plutôt que partagé avec le code des plans : ça évite
        // de toucher au code plan (stable) et garde les deux totalement indépendants.
        // Annotations stockées dans photoAnnotations[photoId] — jamais sur le blob original de la photo.
        let photoAnnotCanvas = null, photoAnnotCtx = null, photoAnnotImageEl = null;
        let photoAnnotView = { scale: 1, offsetX: 0, offsetY: 0 };
        let photoAnnotTool = 'pan';
        let photoAnnotColor = '#FB394A';
        let photoAnnotDrawing = null;
        let photoAnnotPointers = new Map();
        let photoAnnotPinchStartDist = null, photoAnnotPinchStartScale = null;
        let photoAnnotDragStart = null;
        let currentAnnotPhotoId = null;
        let currentAnnotOnDelete = null;

        async function openPhotoAnnotator(photoId, onDelete) {
            const url = await getPhotoURL(photoId);
            if (!url) { showToast("Photo introuvable dans le stockage.", "error"); return; }
            currentAnnotPhotoId = photoId;
            currentAnnotOnDelete = onDelete || null;
            if (!photoAnnotCanvas) initPhotoAnnotCanvasEvents();
            setPhotoAnnotTool('pan');
            photoAnnotImageEl = new Image();
            photoAnnotImageEl.onload = () => {
                document.getElementById('photoAnnotOverlay').style.display = 'flex';
                photoAnnotResetView();
            };
            photoAnnotImageEl.src = url;
        }

        function closePhotoAnnotator() {
            document.getElementById('photoAnnotOverlay').style.display = 'none';
            currentAnnotPhotoId = null;
            currentAnnotOnDelete = null;
        }

        async function deleteCurrentAnnotatedPhoto() {
            if (!currentAnnotPhotoId || !currentAnnotOnDelete) return;
            if (!(await uiConfirm("Supprimer cette photo ?", { okLabel: "Supprimer", danger: true }))) return;
            const pid = currentAnnotPhotoId;
            currentAnnotOnDelete(pid);
            delete photoAnnotations[pid];
            saveData();
            closePhotoAnnotator();
        }

        function setPhotoAnnotTool(tool) {
            photoAnnotTool = tool;
            document.querySelectorAll('#photoAnnotOverlay .plan-tool-btn').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
        }
        function setPhotoAnnotColor(color, el) {
            photoAnnotColor = color;
            document.querySelectorAll('#photoAnnotOverlay .plan-color-swatch').forEach(s => s.classList.remove('active'));
            el.classList.add('active');
        }

        function initPhotoAnnotCanvasEvents() {
            photoAnnotCanvas = document.getElementById('photoAnnotCanvas');
            if (!photoAnnotCanvas) return;
            photoAnnotCtx = photoAnnotCanvas.getContext('2d');
            photoAnnotCanvas.addEventListener('pointerdown', onPhotoAnnotPointerDown);
            photoAnnotCanvas.addEventListener('pointermove', onPhotoAnnotPointerMove);
            photoAnnotCanvas.addEventListener('pointerup', onPhotoAnnotPointerUp);
            photoAnnotCanvas.addEventListener('pointercancel', onPhotoAnnotPointerUp);
            photoAnnotCanvas.addEventListener('wheel', onPhotoAnnotWheel, { passive: false });
            window.addEventListener('resize', () => { if (currentAnnotPhotoId) { resizePhotoAnnotCanvasToContainer(); redrawPhotoAnnot(); } });
        }

        function resizePhotoAnnotCanvasToContainer() {
            if (!photoAnnotCanvas) return;
            const rect = photoAnnotCanvas.getBoundingClientRect();
            if (rect.width > 0) photoAnnotCanvas.width = rect.width;
            if (rect.height > 0) photoAnnotCanvas.height = rect.height;
        }

        function photoAnnotResetView() {
            resizePhotoAnnotCanvasToContainer();
            if (photoAnnotImageEl && photoAnnotImageEl.naturalWidth) {
                const scaleX = photoAnnotCanvas.width / photoAnnotImageEl.naturalWidth;
                const scaleY = photoAnnotCanvas.height / photoAnnotImageEl.naturalHeight;
                photoAnnotView.scale = Math.min(scaleX, scaleY) * 0.95;
                photoAnnotView.offsetX = (photoAnnotCanvas.width - photoAnnotImageEl.naturalWidth * photoAnnotView.scale) / 2;
                photoAnnotView.offsetY = (photoAnnotCanvas.height - photoAnnotImageEl.naturalHeight * photoAnnotView.scale) / 2;
            }
            redrawPhotoAnnot();
        }

        function photoAnnotToWorld(px, py) {
            return { x: (px - photoAnnotView.offsetX) / photoAnnotView.scale, y: (py - photoAnnotView.offsetY) / photoAnnotView.scale };
        }

        function photoAnnotZoomAtPoint(factor, px, py) {
            const before = photoAnnotToWorld(px, py);
            photoAnnotView.scale = Math.min(6, Math.max(0.2, photoAnnotView.scale * factor));
            photoAnnotView.offsetX = px - before.x * photoAnnotView.scale;
            photoAnnotView.offsetY = py - before.y * photoAnnotView.scale;
            redrawPhotoAnnot();
        }
        function photoAnnotZoom(factor) { if (photoAnnotCanvas) photoAnnotZoomAtPoint(factor, photoAnnotCanvas.width / 2, photoAnnotCanvas.height / 2); }

        function onPhotoAnnotWheel(e) {
            e.preventDefault();
            const rect = photoAnnotCanvas.getBoundingClientRect();
            photoAnnotZoomAtPoint(e.deltaY < 0 ? 1.1 : 0.9, e.clientX - rect.left, e.clientY - rect.top);
        }

        function hitTestPhotoAnnotation(wx, wy) {
            const tol = 16 / photoAnnotView.scale;
            const list = photoAnnotations[currentAnnotPhotoId] || [];
            for (let i = list.length - 1; i >= 0; i--) {
                const a = list[i];
                if (a.type === 'line' || a.type === 'arrow') {
                    if (distToSegment(wx, wy, a.x1, a.y1, a.x2, a.y2) <= tol) return a.id;
                } else if (a.type === 'rect' || a.type === 'circle') {
                    const minX = Math.min(a.x1, a.x2), maxX = Math.max(a.x1, a.x2);
                    const minY = Math.min(a.y1, a.y2), maxY = Math.max(a.y1, a.y2);
                    const inside = wx >= minX && wx <= maxX && wy >= minY && wy <= maxY;
                    const nearEdge =
                        (wx >= minX - tol && wx <= maxX + tol && (Math.abs(wy - minY) <= tol || Math.abs(wy - maxY) <= tol)) ||
                        (wy >= minY - tol && wy <= maxY + tol && (Math.abs(wx - minX) <= tol || Math.abs(wx - maxX) <= tol));
                    if (inside || nearEdge) return a.id;
                } else if (a.type === 'pencil' && a.points && a.points.length > 1) {
                    for (let j = 0; j < a.points.length - 1; j++) {
                        if (distToSegment(wx, wy, a.points[j].x, a.points[j].y, a.points[j + 1].x, a.points[j + 1].y) <= tol) return a.id;
                    }
                }
            }
            return null;
        }

        function deletePhotoAnnotation(id) {
            const list = photoAnnotations[currentAnnotPhotoId];
            if (!list) return;
            photoAnnotations[currentAnnotPhotoId] = list.filter(a => a.id !== id);
            saveDataDebounced(true);
            redrawPhotoAnnot();
        }

        function onPhotoAnnotPointerDown(e) {
            photoAnnotCanvas.setPointerCapture(e.pointerId);
            const rect = photoAnnotCanvas.getBoundingClientRect();
            const px = e.clientX - rect.left, py = e.clientY - rect.top;
            photoAnnotPointers.set(e.pointerId, { x: px, y: py });

            if (photoAnnotPointers.size === 2) {
                const pts = Array.from(photoAnnotPointers.values());
                photoAnnotPinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                photoAnnotPinchStartScale = photoAnnotView.scale;
                photoAnnotDrawing = null;
                return;
            }

            const world = photoAnnotToWorld(px, py);
            if (photoAnnotTool === 'pan') { photoAnnotDragStart = { px, py, ox: photoAnnotView.offsetX, oy: photoAnnotView.offsetY }; return; }
            if (photoAnnotTool === 'delete') {
                const hitId = hitTestPhotoAnnotation(world.x, world.y);
                if (hitId) { deletePhotoAnnotation(hitId); showToast('Élément supprimé'); }
                return;
            }
            if (['line', 'rect', 'arrow', 'circle'].includes(photoAnnotTool)) {
                photoAnnotDrawing = { id: 'a' + Date.now(), type: photoAnnotTool, color: photoAnnotColor, width: 3, x1: world.x, y1: world.y, x2: world.x, y2: world.y };
                return;
            }
            if (photoAnnotTool === 'pencil') {
                photoAnnotDrawing = { id: 'a' + Date.now(), type: 'pencil', color: photoAnnotColor, width: 3, points: [{ x: world.x, y: world.y }] };
            }
        }

        function onPhotoAnnotPointerMove(e) {
            if (!photoAnnotPointers.has(e.pointerId)) return;
            const rect = photoAnnotCanvas.getBoundingClientRect();
            const px = e.clientX - rect.left, py = e.clientY - rect.top;
            photoAnnotPointers.set(e.pointerId, { x: px, y: py });

            if (photoAnnotPointers.size === 2) {
                const pts = Array.from(photoAnnotPointers.values());
                const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
                if (photoAnnotPinchStartDist) photoAnnotView.scale = Math.min(6, Math.max(0.2, photoAnnotPinchStartScale * (dist / photoAnnotPinchStartDist)));
                redrawPhotoAnnot();
                return;
            }

            if (photoAnnotTool === 'pan' && photoAnnotDragStart) {
                photoAnnotView.offsetX = photoAnnotDragStart.ox + (px - photoAnnotDragStart.px);
                photoAnnotView.offsetY = photoAnnotDragStart.oy + (py - photoAnnotDragStart.py);
                redrawPhotoAnnot();
                return;
            }

            if (photoAnnotDrawing) {
                const world = photoAnnotToWorld(px, py);
                if (photoAnnotDrawing.type === 'pencil') photoAnnotDrawing.points.push({ x: world.x, y: world.y });
                else { photoAnnotDrawing.x2 = world.x; photoAnnotDrawing.y2 = world.y; }
                redrawPhotoAnnot();
            }
        }

        function onPhotoAnnotPointerUp(e) {
            photoAnnotPointers.delete(e.pointerId);
            if (photoAnnotPointers.size < 2) photoAnnotPinchStartDist = null;
            photoAnnotDragStart = null;
            if (photoAnnotDrawing) {
                if (!photoAnnotations[currentAnnotPhotoId]) photoAnnotations[currentAnnotPhotoId] = [];
                logAction('annotation_photo');
                photoAnnotations[currentAnnotPhotoId].push(photoAnnotDrawing);
                saveDataDebounced(true);
                photoAnnotDrawing = null;
                redrawPhotoAnnot();
            }
        }

        function redrawPhotoAnnot() {
            if (!photoAnnotCanvas || !photoAnnotCtx) return;
            photoAnnotCtx.setTransform(1, 0, 0, 1, 0, 0);
            photoAnnotCtx.clearRect(0, 0, photoAnnotCanvas.width, photoAnnotCanvas.height);
            photoAnnotCtx.fillStyle = '#dfe4e8';
            photoAnnotCtx.fillRect(0, 0, photoAnnotCanvas.width, photoAnnotCanvas.height);
            photoAnnotCtx.save();
            photoAnnotCtx.translate(photoAnnotView.offsetX, photoAnnotView.offsetY);
            photoAnnotCtx.scale(photoAnnotView.scale, photoAnnotView.scale);
            if (photoAnnotImageEl && photoAnnotImageEl.complete && photoAnnotImageEl.naturalWidth) photoAnnotCtx.drawImage(photoAnnotImageEl, 0, 0);
            (photoAnnotations[currentAnnotPhotoId] || []).forEach(a => drawAnnotation(photoAnnotCtx, a, photoAnnotView.scale));
            if (photoAnnotDrawing) drawAnnotation(photoAnnotCtx, photoAnnotDrawing, photoAnnotView.scale);
            photoAnnotCtx.restore();
        }

        // Rendu hors-écran d'un plan (image + annotations, sans pan/zoom) pour l'export PDF
        // Rendu hors-écran d'un plan + ses annotations (utilisé par les exports Excel/PDF).
        // - fond blanc (évite un fond noir si l'image a de la transparence)
        // - annotations mises à l'échelle comme à l'écran (l'écran affiche ~800 px de large) :
        //   avant, sur une image de 2000 px les marqueurs faisaient 14 px => quasi invisibles.
        // - renvoie null si l'image ne se charge pas (l'appelant retombe sur l'image brute)
        function renderPlanToOffscreenCanvas(plan) {
            return new Promise((resolve) => {
                const img = new Image();
                img.onload = () => {
                    try {
                        const canvas = document.createElement('canvas');
                        canvas.width = img.naturalWidth || 800;
                        canvas.height = img.naturalHeight || 600;
                        const ctx = canvas.getContext('2d');
                        ctx.fillStyle = '#ffffff';
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        ctx.drawImage(img, 0, 0);
                        const viewScale = 800 / canvas.width;
                        (plan.annotations || []).forEach(a => drawAnnotation(ctx, a, viewScale));
                        resolve(canvas);
                    } catch (e) { console.warn('Rendu du plan impossible', e); resolve(null); }
                };
                img.onerror = () => resolve(null);
                img.src = plan.image;
            });
        }

        // --- Liste des annotations (édition / suppression / liaison au bilan) ---
        // Un marqueur lié à une observation (a.nodeId + a.critName) donne accès aux photos de CE
        // critère (nodeData[nodeId].critPhotos[critName]) directement depuis le plan. C'est la même
        // réserve de photos que celle affichée dans la fiche du local : ajouter une photo ici ou
        // depuis la fiche revient au même.
        function renderAnnotationList() {
            const container = document.getElementById('planAnnotationList');
            if (!container) return;
            const plan = plansData[currentPlanIndex];
            if (!plan) { container.innerHTML = ''; return; }
            const obs = collectAllObservations();
            const markers = plan.annotations.filter(a => a.type === 'marker');
            if (markers.length === 0) {
                container.innerHTML = '<p style="color:var(--text-muted); font-size:0.9rem;">Aucun marqueur sur ce plan.</p>';
                return;
            }
            container.innerHTML = markers.map(a => {
                if (a.markerKind === 'room' || (a.nodeId && !a.critName && a.roomLabel)) {
                    const room = a.nodeId && findNode(a.nodeId);
                    const roomName = room ? room.label : (a.roomLabel || 'Local supprimé');
                    return `<div class="plan-annot-row" style="flex-wrap:wrap;">
                        <span class="plan-annot-badge" style="background:${a.color || '#3553CF'}">${a.num}</span>
                        <strong style="min-width:90px;">🚪 ${escapeHtml(roomName)}</strong>
                        <small style="color:var(--text-muted);">Repère de local</small>
                        <button type="button" class="btn" style="padding:6px 10px; background:var(--danger-color); color:var(--surface); flex:none;" onclick="deleteAnnotation('${a.id}')">&#128465;</button>
                    </div>`;
                }
                const structKey = a.nodeId && a.critName ? a.nodeId + '::' + a.critName : '';
                const isManual = !!a.link && !structKey;
                const options = obs.map(o => {
                    const key = o.nodeId + '::' + o.critName;
                    return `<option value="${escapeHtml(key)}" ${structKey === key ? 'selected' : ''}>${escapeHtml((o.gravity === 'red' ? '🔴 ' : '🟠 ') + o.label + ' — ' + o.value)}</option>`;
                }).join('');
                const linkHtml = `<select onchange="setAnnotLinkFromSelect('${a.id}', this.value)">
                        <option value="">-- Lier à une observation --</option>
                        ${options}
                        <option value="__manual__" ${isManual ? 'selected' : ''}>Autre (texte libre)</option>
                    </select>
                    <input type="text" placeholder="Description libre" value="${isManual ? escapeHtml(a.link) : ''}"
                        style="display:${(!structKey) ? 'block' : 'none'}"
                        onchange="setAnnotLinkManual('${a.id}', this.value)">`;
                const photoGalleryHtml = structKey ? `<div class="plan-annot-photos" id="annotPhotos_${a.id}" data-node="${escapeHtml(a.nodeId)}" data-crit="${escapeHtml(a.critName)}"></div>
                    <label class="btn" style="padding:6px 10px; flex:none; cursor:pointer;">&#128247;
                        <input type="file" accept="image/*" capture="environment" multiple style="display:none" onchange="handleAnnotPhoto('${a.id}', this)">
                    </label>` : '';
                return `<div class="plan-annot-row" style="flex-wrap:wrap;">
                    <span class="plan-annot-badge" style="background:${a.color || 'var(--primary-color)'}">${a.num}</span>
                    <strong style="min-width:90px;">Marqueur</strong>
                    ${linkHtml}
                    ${photoGalleryHtml}
                    <button type="button" class="btn" style="padding:6px 10px; background:var(--danger-color); color:var(--surface); flex:none;" onclick="deleteAnnotation('${a.id}')">&#128465;</button>
                </div>`;
            }).join('');
            markers.forEach(a => { if (a.nodeId && a.critName) renderAnnotPhotoGallery(a); });
        }

        function setAnnotLinkFromSelect(annotId, value) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const a = plan.annotations.find(x => x.id === annotId);
            if (!a) return;
            if (value === '__manual__' || value === '') {
                a.nodeId = null; a.critName = null;
                if (value === '__manual__') a.link = ''; else a.link = '';
                renderAnnotationList();
                saveDataDebounced(true);
                return;
            }
            const [nodeId, critName] = value.split('::');
            const obs = collectAllObservations().find(o => o.nodeId === nodeId && o.critName === critName);
            a.nodeId = nodeId; a.critName = critName;
            a.link = obs ? (obs.label + ' : ' + obs.value) : ''; // texte conservé pour l'export Excel/PDF (lecture seule)
            renderAnnotationList();
            saveDataDebounced(true);
        }

        function setAnnotLinkManual(annotId, value) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const a = plan.annotations.find(x => x.id === annotId);
            if (!a) return;
            a.nodeId = null; a.critName = null;
            a.link = value;
            saveDataDebounced(true);
        }

        async function renderAnnotPhotoGallery(a) {
            const el = document.getElementById('annotPhotos_' + a.id);
            if (!el) return;
            const ids = ((nodeData[a.nodeId] || {}).critPhotos || {})[a.critName] || [];
            el.innerHTML = '';
            for (const photoId of ids) {
                const img = document.createElement('img');
                img.alt = '⏳'; img.decoding = 'async';       // sablier tant que l'image n'est pas chargée
                img.classList.add('photo-loading');
                img.onclick = () => {
                    if (img.classList.contains('photo-missing')) {
                        showToast("Photo introuvable dans le stockage (perdue ou base réinitialisée).", "error");
                        return;
                    }
                    openPhotoAnnotator(photoId, (pid) => {
                        nodeData[a.nodeId].critPhotos[a.critName] = nodeData[a.nodeId].critPhotos[a.critName].filter(id => id !== pid);
                        saveData();
                        deletePhoto(pid);
                        renderAnnotPhotoGallery(a);
                    });
                };
                el.appendChild(img);
                getPhotoURL(photoId).then(url => {
                    img.classList.remove('photo-loading');
                    if (url) { img.src = url; }
                    else { img.alt = '⚠️'; img.classList.add('photo-missing'); console.warn('Photo introuvable dans photoStore :', photoId); }
                });
            }
        }

        async function handleAnnotPhoto(annotId, input) {
            const plan = plansData[currentPlanIndex];
            const a = plan && plan.annotations.find(x => x.id === annotId);
            const files = Array.from(input.files);
            input.value = '';
            if (!a || !a.nodeId || !a.critName) return;
            await addCritPhotos(a.nodeId, a.critName, files, () => renderAnnotPhotoGallery(a));
        }

        function deleteAnnotation(annotId) {
            const plan = plansData[currentPlanIndex];
            if (!plan) return;
            const idx = plan.annotations.findIndex(x => x.id === annotId);
            if (idx === -1) return;
            const wasMarker = plan.annotations[idx].type === 'marker';
            plan.annotations.splice(idx, 1);
            if (wasMarker) renumberMarkerGroups(plan);
            saveDataDebounced(true);
            redrawPlan();
            renderAnnotationList();
        }

        // --- EXPORT / IMPORT JSON ---
        // schemaVersion : à incrémenter si la forme du JSON change (utile pour l'import et la future comparaison SI-VTB).
        const EXPORT_SCHEMA_VERSION = 1;

        function blobToBase64(blob) {
            return new Promise((resolve, reject) => {
                const r = new FileReader();
                r.onload = () => resolve(r.result); // data:...;base64,....
                r.onerror = reject;
                r.readAsDataURL(blob);
            });
        }
        function base64ToBlob(dataUrl) {
            const [meta, b64] = dataUrl.split(',');
            const mime = meta.match(/data:(.*?);base64/)[1];
            const bin = atob(b64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            return new Blob([arr], { type: mime });
        }

        // --- SAUVEGARDE : partage natif + date de dernière sauvegarde (par visite) ---
        const BACKUP_KEY = 'vtb_last_backup';
        function getBackupDates() { try { return JSON.parse(localStorage.getItem(BACKUP_KEY) || '{}'); } catch (e) { return {}; } }
        function markBackup(id) { try { const d = getBackupDates(); d[id] = Date.now(); localStorage.setItem(BACKUP_KEY, JSON.stringify(d)); } catch (e) {} }
        function backupStatusHTML(data) {
            const t = getBackupDates()[data.id];
            if (!t) return '<small style="display:block;color:var(--danger-color);font-weight:600;">⚠ Jamais sauvegardée</small>';
            const when = new Date(t).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
            if ((data.timestamp || 0) > t) return '<small style="display:block;color:var(--danger-color);font-weight:600;">⚠ Modifiée depuis la dernière sauvegarde (' + when + ')</small>';
            return '<small style="display:block;color:var(--text-muted);">Sauvegardée le ' + when + '</small>';
        }
        // Menu de partage du téléphone si disponible, sinon téléchargement classique.
        async function shareOrDownloadJSON(obj, filename, inspId, markIt) {
            const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
            let done = false;
            try {
                const file = new File([blob], filename, { type: 'application/json' });
                if (navigator.canShare && navigator.canShare({ files: [file] })) {
                    await navigator.share({ files: [file], title: filename });
                    done = true;
                }
            } catch (e) {
                if (e && e.name === 'AbortError') return; // l'agent a fermé le menu : rien n'est sauvegardé
            }
            if (!done) downloadJSON(obj, filename);
            if (markIt) { markBackup(inspId); loadDashboard(); }
        }

        function downloadJSON(obj, filename) {
            const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = filename;
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
        }

        // withPhotos=false : export "léger" (comparaison, SI-VTB) — sans aucune image.
        // withPhotos=true  : export "complet" (sauvegarde/restauration) — photos et plans en base64.
        async function exportInspectionJSON(id, withPhotos) {
            const tx = db.transaction("formData", "readonly");
            const data = await new Promise((res, rej) => {
                const req = tx.objectStore("formData").get(id);
                req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
            });
            if (!data) { showToast("Visite introuvable.", "error"); return; }

            const out = {
                schemaVersion: EXPORT_SCHEMA_VERSION,
                exportType: withPhotos ? "full" : "light",
                exportedAt: new Date().toISOString(),
                inspectionId: data.id,
                fields: data.fields,
                tree: data.tree,
                nodeData: data.nodeData,
                photoAnnotations: data.photoAnnotations || {},
                journal: data.journal || [],
                globalFiches: data.globalFiches || [],
                plans: (data.plans || []).map(p => {
                    const { image, ...rest } = p; // jamais de data URL résiduelle en léger
                    return rest;
                })
            };

            if (withPhotos) {
                const photoIds = new Set();
                Object.values(data.nodeData || {}).forEach(nd => {
                    (nd.photos || []).forEach(pid => photoIds.add(pid));
                    Object.values(nd.critPhotos || {}).forEach(list => (list || []).forEach(pid => photoIds.add(pid)));
                });
                (data.plans || []).forEach(p => { if (p.imageId) photoIds.add(p.imageId); });
                (data.globalFiches || []).forEach(g => (g.photos || []).forEach(pid => photoIds.add(pid)));

                out.photos = {};
                for (const pid of photoIds) {
                    const blob = await getPhotoBlob(pid);
                    if (blob) out.photos[pid] = await blobToBase64(blob);
                }
            }

            const safeName = (data.fields.etablissement || "visite").replace(/[^a-z0-9_-]+/gi, "_");
            await shareOrDownloadJSON(out, `VTB_${safeName}_${withPhotos ? "sauvegarde" : "export"}.json`, id, withPhotos);
        }

        // PRÉPARATION D'UNE VISITE = Infos générales (étape 1, préconisations comprises) + plans + arborescence
        // de la structure (sans aucune observation). Même format JSON que la sauvegarde : l'import le
        // reconnaît (exportType "prep") et crée une NOUVELLE inspection prête à être visitée.
        async function exportPreparationJSON(id) {
            const data = await new Promise((res, rej) => {
                const req = db.transaction("formData", "readonly").objectStore("formData").get(id);
                req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
            });
            if (!data) { showToast("Visite introuvable.", "error"); return; }
            const keep = new Set(Array.from(document.querySelectorAll('#step-1 [name]')).map(e => e.name));
            keep.add('f_element_bati_innerHTML');
            keep.add('f_aire_ext_innerHTML');
            const fields = {};
            Object.entries(data.fields || {}).forEach(([k, v]) => { if (keep.has(k)) fields[k] = v; });

            const plans = (data.plans || []).map(p => { const { image, ...rest } = p; return p.imageId ? rest : p; });
            const photos = {};
            for (const p of plans) {
                if (!p.imageId) continue;
                const blob = await getPhotoBlob(p.imageId);
                if (blob) photos[p.imageId] = await blobToBase64(blob);
            }
            const out = {
                schemaVersion: EXPORT_SCHEMA_VERSION, exportType: "prep", exportedAt: new Date().toISOString(),
                inspectionId: data.id, fields, tree: data.tree || defaultTree(), nodeData: {}, photoAnnotations: {},
                journal: [], globalFiches: [], plans, photos
            };
            const clean = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9_-]+/gi, "_").replace(/^_+|_+$/g, "");
            const parts = ["VTB", "PREPARATION", clean(fields.etablissement) || "visite", clean(fields.element_bati_lib), clean(fields.date_visite)].filter(Boolean);
            downloadJSON(out, parts.join("_") + ".json");
            showToast("Préparation exportée.", "success");
        }

        async function importInspectionJSON(file) {
            if (!file) return;
            let raw;
            if (file.size > 400 * 1024 * 1024) { showToast("Fichier trop volumineux (> 400 Mo).", "error"); return; }
            try { raw = JSON.parse(await file.text()); }
            catch (e) { showToast("Fichier JSON invalide.", "error"); return; }

            if (!raw || raw.schemaVersion !== EXPORT_SCHEMA_VERSION) {
                showToast("Version de schéma JSON non reconnue (" + (raw && raw.schemaVersion) + ").", "error");
                return;
            }
            const invalid = validateImportedInspection(raw);
            if (invalid) { showToast("Import refusé : " + invalid + ".", "error"); return; }
            const isPrep = raw.exportType === "prep";
            if (!(await uiConfirm((isPrep ? "Créer une NOUVELLE visite à partir de la préparation « " : "Importer « ") + (raw.fields && raw.fields.etablissement || "cette visite") + (isPrep ? " » ?" : " » comme une NOUVELLE visite ?"), { okLabel: 'Importer' }))) return;

            const newId = 'insp_' + Date.now();
            const idMap = {}; // ancien photoId -> nouveau photoId (évite toute collision avec des photos déjà en base)

            if ((raw.exportType === "full" || raw.exportType === "prep") && raw.photos) {
                for (const oldPid of Object.keys(raw.photos)) {
                    const blob = base64ToBlob(raw.photos[oldPid]);
                    const newPid = newPhotoId();
                    await putPhoto(newPid, blob, newId);
                    idMap[oldPid] = newPid;
                }
            }
            const remap = (pid) => idMap[pid] || null; // en import léger, les références photo sont abandonnées (pas d'image dans le fichier)

            const nodeData = {};
            Object.entries(raw.nodeData || {}).forEach(([nid, nd]) => {
                nodeData[nid] = {
                    fields: nd.fields || {},
                    photos: (nd.photos || []).map(remap).filter(Boolean),
                    critPhotos: Object.fromEntries(Object.entries(nd.critPhotos || {}).map(([k, list]) => [k, (list || []).map(remap).filter(Boolean)]))
                };
            });
            const plans = (raw.plans || []).map(p => p.imageId ? Object.assign({}, p, { imageId: remap(p.imageId) || p.imageId }) : p);

            // Annotations de photos : remappées comme les photos elles-mêmes (mêmes idMap).
            // En import léger, aucune photo n'est présente donc idMap est vide : ces annotations
            // sont abandonnées (elles n'auraient plus de photo à afficher de toute façon).
            const photoAnnotations = {};
            Object.entries(raw.photoAnnotations || {}).forEach(([oldPid, list]) => {
                const newPid = remap(oldPid);
                if (newPid) photoAnnotations[newPid] = list;
            });

            const tx = db.transaction("formData", "readwrite");
            tx.objectStore("formData").put({ id: newId, fields: raw.fields || {}, tree: raw.tree || defaultTree(), nodeData, plans, photoAnnotations, journal: raw.journal || [], globalFiches: (raw.globalFiches || []).map(g => Object.assign({}, g, { photos: (g.photos || []).map(remap).filter(Boolean) })), timestamp: Date.now() });
            tx.oncomplete = () => { showToast(isPrep ? "Préparation importée : nouvelle visite créée." : "Visite importée.", "success"); loadDashboard(); };
            tx.onerror = () => showToast("Échec de l'import.", "error");
        }

        // --- COMPARAISON ENTRE DEUX INSPECTIONS ---
        // Appariement par CHEMIN de libellés (ex: "RDC > Bureau 1"), pas par id : deux exports
        // différents n'ont jamais les mêmes ids de nœud. Limite connue : un local renommé entre
        // les deux inspections n'est pas reconnu comme le même lieu (traité comme ajouté + supprimé).
        function buildPathIndex(tree) {
            const index = new Map(); // path -> {node, gravities: {critName: 'red'|'orange'|null}}
            function walk(node, path) {
                const p = path ? path + ' > ' + node.label : node.label;
                if (node.type !== 'batiment') index.set(p, node);
                (node.children || []).forEach(c => walk(c, p));
            }
            walk(tree, '');
            return index;
        }

        // Pire gravité par critère pour un nœud donné, à partir d'un nodeData externe (pas celui en cours d'édition).
        function critGravities(node, nodeDataMap) {
            const f = (nodeDataMap[node.id] || {}).fields || {};
            const out = {};
            groupCriteria(templateForType(node.type).criteria).forEach(g => {
                if (OPTIONAL_CATEGORIES.includes(g.cat) && f[catSlug(g.cat)] === 'non') return;
                g.items.forEach(c => {
                    const v = String(f[c.name] == null ? '' : f[c.name]).trim();
                    out[c.name] = { label: c.critere, value: v, gravity: c.options ? gravityOf(c, v) : (v ? 'orange' : null) };
                });
            });
            return out;
        }

        // Une case vide et une réponse verte sont au même niveau (aucune n'est un désordre) :
        // sinon, remplir un champ resté vide avec une bonne réponse serait signalé comme une aggravation.
        const GRANK2 = { null: 0, undefined: 0, green: 0, grey: 0, orange: 1, red: 2 };

        function compareInspections(oldData, newData) {
            const oldIndex = buildPathIndex(oldData.tree || defaultTree());
            const newIndex = buildPathIndex(newData.tree || defaultTree());
            const rows = { added: [], removed: [], worsened: [], improved: [], unverified: [] };

            newIndex.forEach((node, path) => {
                if (!oldIndex.has(path)) { rows.added.push(path); return; }
                const oldNode = oldIndex.get(path);
                const gOld = critGravities(oldNode, oldData.nodeData || {});
                const gNew = critGravities(node, newData.nodeData || {});
                const names = new Set([...Object.keys(gOld), ...Object.keys(gNew)]);
                names.forEach(name => {
                    const before = gOld[name], after = gNew[name];
                    // Non observable à la nouvelle visite : on ne peut ni conclure à une amélioration ni à une aggravation
                    if (after && after.gravity === 'grey') {
                        if (before && before.gravity && before.gravity !== 'grey') rows.unverified.push({ path, critere: after.label, avant: before.value, apres: after.value });
                        return;
                    }
                    const rBefore = GRANK2[before ? before.gravity : null] || 0;
                    const rAfter = GRANK2[after ? after.gravity : null] || 0;
                    if (rAfter > rBefore) rows.worsened.push({ path, critere: (after || before).label, avant: before ? before.value : '(absent)', apres: after ? after.value : '(absent)' });
                    else if (rAfter < rBefore) rows.improved.push({ path, critere: (after || before).label, avant: before ? before.value : '(absent)', apres: after ? after.value : '(absent)' });
                });
            });
            oldIndex.forEach((node, path) => { if (!newIndex.has(path)) rows.removed.push(path); });
            return rows;
        }

        function renderComparisonReport(rows) {
            const section = (title, items, render) => items.length === 0 ? '' :
                `<h3>${title} (${items.length})</h3><table style="width:100%; border-collapse:collapse; margin-bottom:15px;">${items.map(render).join('')}</table>`;
            const rowHtml = r => `<tr><td style="padding:4px; border-bottom:1px solid #eee;">${escapeHtml(r.path)}</td><td style="padding:4px; border-bottom:1px solid #eee;">${escapeHtml(r.critere)}</td><td style="padding:4px; border-bottom:1px solid #eee; color:var(--text-muted);">${escapeHtml(r.avant)} &rarr; ${escapeHtml(r.apres)}</td></tr>`;
            let html = '';
            html += section('&#128308; Désordres nouveaux ou aggravés', rows.worsened, rowHtml);
            html += section('&#128994; Désordres améliorés ou résolus', rows.improved, rowHtml);
            html += section('&#9898; Non observables lors de la nouvelle visite (à revérifier)', rows.unverified, rowHtml);
            html += section('&#10133; Locaux ajoutés', rows.added, p => `<tr><td style="padding:4px; border-bottom:1px solid #eee;">${escapeHtml(p)}</td></tr>`);
            html += section('&#10060; Locaux non retrouvés (renommés ou supprimés)', rows.removed, p => `<tr><td style="padding:4px; border-bottom:1px solid #eee;">${escapeHtml(p)}</td></tr>`);
            if (!html) html = '<p>Aucune différence détectée entre les deux visites.</p>';
            return html;
        }

        async function readJSONFile(file) {
            const raw = JSON.parse(await file.text());
            if (raw.schemaVersion !== EXPORT_SCHEMA_VERSION) throw new Error('Version de schéma non reconnue dans ' + file.name);
            return raw;
        }

        async function startComparison(fileList) {
            const files = Array.from(fileList || []);
            if (files.length !== 2) { showToast("Sélectionnez exactement 2 fichiers JSON (la visite précédente puis l'actuelle).", "error"); return; }
            let a, b;
            try { [a, b] = await Promise.all(files.map(readJSONFile)); }
            catch (e) { showToast(e.message || "Fichier JSON invalide.", "error"); return; }
            // La plus ancienne (exportedAt) est traitée comme "avant".
            const [oldData, newData] = (a.exportedAt || '') <= (b.exportedAt || '') ? [a, b] : [b, a];
            const rows = compareInspections(oldData, newData);
            document.getElementById('compareModalBody').innerHTML =
                `<p style="color:var(--text-muted);">« ${escapeHtml(oldData.fields.etablissement || '?')} » (${escapeHtml((oldData.exportedAt || '').slice(0,10))}) &rarr; « ${escapeHtml(newData.fields.etablissement || '?')} » (${escapeHtml((newData.exportedAt || '').slice(0,10))})</p>`
                + renderComparisonReport(rows);
            document.getElementById('compareModalOverlay').style.display = 'block';
        }

        // --- DASHBOARD FUNCTIONS ---
        function loadDashboard() {
            try { vtbRefreshStorage(); vtbApplyContrast(localStorage.getItem('vtb_contrast') === '1'); } catch (e) { /* diagnostic facultatif */ }
            currentStep = 0;
            currentInspectionId = null;
            clearPhotoCache();
            showStep(0);
            updateReferentielStatus();

            const listContainer = document.getElementById('inspectionsList');
            listContainer.innerHTML = '<p style="color: var(--text-muted);">Chargement...</p>';

            if(!db) return;
            const tx = db.transaction("formData", "readonly");
            const store = tx.objectStore("formData");
            const req = store.getAll();

            req.onsuccess = function(e) {
                const results = e.target.result;
                listContainer.innerHTML = '';

                if(results.length === 0) {
                    listContainer.innerHTML = '<p style="color: var(--text-muted);">Aucune visite sauvegardée pour le moment.</p>';
                    return;
                }

                results.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

                results.forEach(data => {
                    const isLegacy = data.id === "current";
                    const title = data.fields.etablissement || (isLegacy ? "Ancienne visite" : "Visite sans nom");
                    const date = data.fields.date_visite || "Date inconnue";

                    const div = document.createElement('div');
                    div.className = "dashboard-item";
                    div.innerHTML = `
                        <div class="dashboard-item-info">
                            <strong>${escapeHtml(title)}</strong>
                            <small>Visite prévue le : ${escapeHtml(date)}</small>${backupStatusHTML(data)}
                        </div>
                        <div class="dashboard-item-actions">
                            <button class="btn btn-next" onclick="openInspection('${data.id}')">Ouvrir</button>
                            <button class="btn btn-camera" onclick="exportInspectionJSON('${data.id}', true)">Sauvegarde</button>
                            <button class="btn btn-camera" onclick="exportPreparationJSON('${data.id}')">Préparation</button>
                            <button class="btn btn-camera" onclick="deleteInspection('${data.id}')">Supprimer</button>
                        </div>
                    `;
                    listContainer.appendChild(div);
                });
            };
        }

        function createNewInspection() {
            currentInspectionId = 'insp_' + Date.now();
            currentInspectionPersisted = false; // rien n'est écrit en base avant la première saisie
            clearPhotoCache();
            document.getElementById("inspectionForm").reset();
            document.getElementById('f_date').valueAsDate = new Date();
            const ebList = document.getElementById('f_element_bati_list');
            if (ebList) ebList.replaceChildren();
            const aeList = document.getElementById('f_aire_ext_list'); if (aeList) aeList.replaceChildren();
            const ebIdField = document.getElementById('f_element_bati_id');
            if (ebIdField) ebIdField.value = ''; 

            structureTree = defaultTree();
            nodeData = {};
            renderTree();

            plansData = [];
            currentPlanIndex = -1;
            photoAnnotations = {};
            journal = [];
            globalFiches = [];
            renderGlobalList();
            logAction('creation_inspection');
            renderPlansUI();

            currentStep = 1;
            showStep(1);
            checkFilledSections();
        }

        function openInspection(id) {
            try {
            currentInspectionId = id;
            currentInspectionPersisted = true;
            clearPhotoCache();
            const tx = db.transaction("formData", "readonly");
            const store = tx.objectStore("formData");
            const req = store.get(id);

            req.onerror = function(e) {
                const err = req.error || (e && e.target && e.target.error) || new Error('Lecture IndexedDB échouée');
                console.error('openInspection: lecture IndexedDB', err);
                showToast('Lecture de la visite impossible : ' + err.message, 'error');
            };
            req.onsuccess = async function(e) {
                try {
                const data = e.target.result;
                if (!data) { showToast('Visite introuvable dans la base de données.', 'error'); return; }
                console.info('openInspection: données récupérées', {id, fieldKeys:Object.keys(data.fields||{}), hasTree:!!data.tree, plans:(data.plans||[]).length});
                if(data) {
                    const form = document.getElementById("inspectionForm");
                    form.reset();
                    const aeList = document.getElementById('f_aire_ext_list');
                    if (aeList) aeList.replaceChildren();

                    if(data.fields['f_element_bati_innerHTML']) {
                        restoreEBOptions(data.fields['f_element_bati_innerHTML'], data.fields.element_bati_lib);
                    }
                    if(data.fields['f_aire_ext_innerHTML']) {
                        restoreEBOptions(data.fields['f_aire_ext_innerHTML'], data.fields.element_ae_lib, 'f_aire_ext_list', 'element_ae_lib');
                    }

                    for(let key in data.fields) {
                        if(key === 'f_element_bati_innerHTML' || key === 'f_aire_ext_innerHTML') continue;
                        const elements = form.elements[key];
                        if(elements) {
                            if (elements.tagName === "SELECT") {
                                if (elements.multiple) {
                                    const vals = Array.isArray(data.fields[key]) ? data.fields[key] : (data.fields[key] == null || data.fields[key] === '' ? [] : [data.fields[key]]);
                                    Array.from(elements.options).forEach(o => { o.selected = vals.includes(o.value); });
                                } else {
                                    elements.value = Array.isArray(data.fields[key]) ? data.fields[key][0] || '' : data.fields[key];
                                }
                            } else if(elements.type === "radio" || elements.length > 0) {
                                Array.from(elements).forEach(el => { if(el.value === data.fields[key]) el.checked = true; });
                            } else if(elements.type === "checkbox") {
                                elements.checked = (elements.value === data.fields[key]); // case seule (ex. préconisations) : .value ne la coche pas
                            } else {
                                elements.value = data.fields[key];
                            }
                        }
                    }
                    if (document.getElementById('f_element_bati_list')) updateEBId(false);
                    structureTree = data.tree || defaultTree();
                    migrateLegacyTree(structureTree, data.fields || {});
                    if (structureTree && structureTree.id === 'root' && structureTree.label === 'Bâtiment') structureTree.label = 'Élément';
                    nodeData = data.nodeData || {};
                    photoAnnotations = data.photoAnnotations || {};
                    journal = data.journal || [];
                    globalFiches = data.globalFiches || []; fgEnsureNums(); treeFocusFiche = '';
                    logAction('ouverture_inspection');
                    renderTree();

                    plansData = data.plans || [];
                    plansData.forEach(renumberMarkerGroups);
                    // Recharge les images de plans depuis le photoStore (le canvas a besoin d'un data URL)
                    for (const p of plansData) {
                        if (p.imageId) p.image = await getPhotoDataURL(p.imageId);
                    }
                    currentPlanIndex = plansData.length > 0 ? 0 : -1;
                    renderPlansUI();

                    currentStep = 1;
                    showStep(1);
                    checkFilledSections();
                }
                } catch (err) {
                    console.error(err);
                    showToast('Ouverture impossible : ' + (err && err.message ? err.message : err), 'error');
                }
            };
            tx.onerror = function() { console.error('openInspection: transaction IndexedDB', tx.error); showToast('Erreur IndexedDB : ' + (tx.error?.message || 'transaction'), 'error'); };
            } catch (err) { console.error('openInspection: erreur synchrone', err); showToast('Ouverture impossible : ' + (err && err.message ? err.message : err), 'error'); }
        }

        async function deleteInspection(id) {
            if(await uiConfirm("Supprimer définitivement cette visite et toutes ses photos ?", { okLabel: "Supprimer", danger: true })) {
                const tx = db.transaction("formData", "readwrite");
                const store = tx.objectStore("formData");
                store.delete(id);
                // Puis suppression en cascade des photos et images de plans de cette inspection
                tx.oncomplete = () => deletePhotosByInspection(id).then(loadDashboard);
            }
        }

        function returnToDashboard() {
            saveData();
            loadDashboard();
        }

        // --- WIZARD NAVIGATION ---
        function checkFilledSections() {
            for(let i = 1; i <= totalSteps; i++) {
                let stepDiv = document.getElementById('step-' + i);
                if (!stepDiv) continue;

                let indicator = document.getElementById('ind-' + i);
                let hasData = false;

                // 0. Cas particulier étape 3 : arborescence de la structure du bâtiment
                if (i === 3) {
                    hasData = Object.keys(nodeData).some(k => nodeHasData(k));
                    if (hasData) indicator.classList.add('filled'); else indicator.classList.remove('filled');
                    continue;
                }

                // 0bis. Cas particulier étape 2 : au moins un plan importé
                if (i === 2) {
                    hasData = plansData.length > 0;
                    if (hasData) indicator.classList.add('filled'); else indicator.classList.remove('filled');
                    continue;
                }

                // 1. Champs de saisie classiques (hors readonly, radio, file)
                let inputs = stepDiv.querySelectorAll('input:not([type="radio"]):not([type="file"]):not([readonly]), textarea, select');
                for (let input of inputs) {
                    if (input.value && input.value.trim() !== '') {
                        hasData = true;
                        break;
                    }
                }

                // 2. CORRIGÉ : vérifie réellement les boutons radio cochés dans cette section
                //    (avant : ce bloc dupliquait par erreur la vérification des photos)
                if (!hasData) {
                    let checkedRadio = stepDiv.querySelector('input[type="radio"]:checked');
                    if (checkedRadio) hasData = true;
                }

                if (hasData) {
                    indicator.classList.add('filled');
                } else {
                    indicator.classList.remove('filled');
                }
            }
        }
        function updateIndicators() {
            const progressWrapper = document.getElementById('progressWrapper');
            if(currentStep === 0) {
                progressWrapper.style.display = 'none';
            } else {
                progressWrapper.style.display = 'block';
                for(let i=1; i<=totalSteps; i++) {
                    let ind = document.getElementById('ind-'+i);
                    ind.classList.remove('active', 'completed'); ind.setAttribute('aria-selected', i === currentStep ? 'true' : 'false');
                    if (i === currentStep) {
                        ind.classList.add('active');
                    } else if (i < currentStep) {
                        ind.classList.add('completed');
                    }
                    if(i === currentStep) {
                        ind.scrollIntoView({behavior: 'smooth', block: 'nearest', inline: 'center'});
                    }
                }
            }
        }
        function showStep(step) {
            if (step === 1) { try { updatePrepHint(); } catch (e) {} }
            document.body.classList.toggle('vtb-compact', step > 0);
            if (step === 4) { try { renderBilanAuto(); } catch (e) { console.error(e); const box = document.getElementById('bilanAuto'); if (box) box.innerHTML = '<p>Bilan indisponible.</p>'; } }
            const applyStep = () => {
                document.querySelectorAll('.step-content').forEach(el => el.classList.remove('active'));
                document.getElementById('step-'+step).classList.add('active');
            };
            applyStep();
            updateIndicators();
            window.scrollTo({top: 0, behavior: 'smooth'});
            checkFilledSections();
            // Le canvas a une taille 0 tant que son conteneur est display:none ;
            // on ne peut le dimensionner correctement qu'une fois l'étape affichée.
            if (step === 2) { setTimeout(() => renderPlansUI(), 60); }
        }
        function nextStep() { if(currentStep > 0 && currentStep < totalSteps) { currentStep++; showStep(currentStep); } }
        function prevStep() { if(currentStep > 1) { currentStep--; showStep(currentStep); } }
        function goToStep(step) { if(currentStep > 0) { currentStep = step; showStep(step); } }

    // ============================================================
    // EXPORTS (Excel + PDF) — une seule source de données normalisée
    // collectReportData() lit le formulaire UNE fois ; buildWorkbook() et buildPdf()
    // ne touchent plus au DOM (elles reçoivent l'objet "data").
    // ============================================================

    // --- Gravité d'un constat -------------------------------------------------
    // "Oui" = désordre pour la plupart des critères ("Fissures ? Oui"), mais c'est
    // CONFORME pour les critères formulés "positivement" (ventilation adéquate, etc.).
    const POSITIVE_VALUES = ["Bon", "Non", "Satisfaisant", "Intègre", "Câble", "Chaîne"];
    // c = définition du critère. c.positive : question formulée positivement (Oui = conforme).
    // c.gravity : surcharge optionnelle { option: 'red'|'orange'|'green' }.
    function gravityOf(c, value) {
        const v = String(value == null ? '' : value).trim();
        if (v === '') return null;
        if (c.gravity && c.gravity[v]) return c.gravity[v];
        if (ETAT_GRAVITY[v]) return ETAT_GRAVITY[v]; // barème 4 états (grey = non observable)
        if (c.positive) {
            if (v === 'Non') return 'red';
            if (v === 'Oui') return 'green';
        }
        if (NEGATIVE_VALUES.includes(v)) return 'red';
        if (MEDIUM_VALUES.includes(v)) return 'orange';
        if (POSITIVE_VALUES.includes(v)) return 'green';
        console.warn('Gravité inconnue :', c.critere, '=', v);
        return null;
    }

    function getNaturalSize(b64) {
        return new Promise(resolve => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth || 800, h: img.naturalHeight || 600 });
            img.onerror = () => resolve({ w: 800, h: 600 });
            img.src = b64;
        });
    }

    function frDate(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
        return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
    }

    // --- Lecture du formulaire ------------------------------------------------

    // Un élément « renseigné » = vu (RAS), inaccessible, ou au moins une saisie / photo / observation / fiche globale.
    function nodeHasContent(n) {
        return !!(n.inaccessible || n.ras || n.obs || (n.photos && n.photos.length) || (n.globals && n.globals.length)
            || (n.rows || []).some(r => r.value || (r.photos && r.photos.length) || r.critere === 'Non applicable'));
    }
    function collectTreeNodes() {
        const nodes = [];
        (function walk(node, path) {
            if (node.type !== 'batiment') {
                const nd = nodeData[node.id] || {};
                const f = nd.fields || {};
                const tpl = templateForType(node.type);
                const rows = [];
                groupCriteria(tpl.criteria).forEach(g => {
                    const cat = g.cat || 'Autres critères';
                    // Catégorie optionnelle marquée "Non" par l'agent : une seule ligne de synthèse,
                    // pas une ligne vide par critère (le lieu n'a pas cet élément).
                    if (OPTIONAL_CATEGORIES.includes(g.cat) && f[catSlug(g.cat)] === 'non') {
                        rows.push({ cat, catStart: true, critere: 'Non applicable', value: '', free: true, gravity: null, photos: [] });
                        return;
                    }
                    g.items.forEach((c, i) => {
                        const v = String(f[c.name] == null ? '' : f[c.name]).trim();
                        const free = !c.options;
                        rows.push({
                            cat, catStart: i === 0,
                            critere: c.critere, value: v, free,
                            gravity: free ? (v ? 'orange' : null) : gravityOf(c, v),
                            photos: ((nd.critPhotos || {})[c.name] || []).slice(),
                            crit: String(f[c.name + '__crit'] || ''),
                            delai: String(f[c.name + '__delai'] || ''),
                            lien: v ? lienTexts(node.id, c.name).join(' ; ') : ''
                        });
                    });
                });
                nodes.push({
                    path: path.join(' > '), type: TYPE_LABELS[node.type] || node.type, rows,
                    obs: String(f.obs_node || '').trim(), photos: (nd.photos || []).slice(),
                    inaccessible: !!f.visite_inaccessible, inaccessibleMotif: String(f.visite_inaccessible_motif || '').trim(), ras: !!f.visite_ras,
                    globals: nodeGlobals(node.id).map(g => ({ ref: fgRef(g), objet: g.objet, critere: g.critere, valeur: g.valeur, crit: g.crit || '', gravity: g.gravity }))
                });
            }
            (node.children || []).forEach(c => walk(c, node.type === 'batiment' ? [c.label] : path.concat(c.label)));
        })(structureTree || defaultTree(), []);
        return nodes;
    }

    // Photo + ses annotations, rendues ensemble (même logique que renderPlanToOffscreenCanvas) :
    // pas d'annotation pour ce photoId => on renvoie la photo brute telle quelle (pas de canvas inutile).
    async function getAnnotatedPhotoDataURL(photoId) {
        const annots = photoAnnotations[photoId];
        const base = await getPhotoDataURL(photoId);
        if (!base || !annots || !annots.length) return base;
        return new Promise(resolve => {
            const img = new Image();
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.naturalWidth || 800;
                    canvas.height = img.naturalHeight || 600;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    const viewScale = 800 / canvas.width; // même échelle de référence que les plans exportés
                    annots.forEach(a => drawAnnotation(ctx, a, viewScale));
                    resolve(canvas.toDataURL('image/jpeg', 0.85));
                } catch (e) { console.warn('Rendu des annotations de photo impossible', e); resolve(base); }
            };
            img.onerror = () => resolve(base);
            img.src = base;
        });
    }

    // Remplace les ids de photos (photoStore) par des data URL, attendues par ExcelJS / jsPDF
    async function resolveTreePhotos(nodes) {
        const toData = async ids => (await Promise.all(ids.map(getAnnotatedPhotoDataURL))).filter(Boolean);
        for (const n of nodes) {
            n.photos = await toData(n.photos);
            for (const r of n.rows) if (r.photos.length) r.photos = await toData(r.photos);
        }
    }

    async function collectReportData() {
        fgEnsureNums();
        const gv = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
        const nv = n => { const el = document.querySelector(`[name="${n}"]`); return el ? el.value.trim() : ''; };
        const sel = document.getElementById('f_element_bati');
        const data = {
            general: {
                etablissement: gv('f_etablissement'), code: gv('f_code'), adresse: gv('f_adresse'),
                elementBati: (sel && sel.selectedIndex > 0) ? sel.options[sel.selectedIndex].text : '',
                date: frDate(gv('f_date')), agents: nv('agents'), direction: nv('direction')
            },
            plans: [],
            tree: collectTreeNodes(),
            bilan: [], inspecteur: nv('inspecteur_final'), signature: nv('signature'),
            issues: []
        };

        await resolveTreePhotos(data.tree);

        for (const plan of plansData) {
            let image = plan.image; // repli : plan sans annotations si le rendu échoue
            try {
                const canvas = await renderPlanToOffscreenCanvas(plan);
                if (canvas) image = canvas.toDataURL('image/jpeg', 0.85);
            } catch (e) { console.warn('Plan exporté sans annotations', e); }
            data.plans.push({
                name: plan.name,
                image,
                markers: (plan.annotations || []).filter(a => a.type === 'marker')
                    .map(a => ({ num: a.num, color: a.color || '#071F32', text: a.link || 'Sans description' }))
            });
        }

        // Liste à plat des désordres (critique / vigilance) pour la synthèse
        const pushIssues = (section, place, rows) => rows.forEach(r => {
            if (r.gravity === 'red' || r.gravity === 'orange') data.issues.push({ gravity: r.gravity, section, place, critere: r.critere, value: r.value + (r.lien ? ' - Lien : ' + r.lien : ''), crit: r.crit || '', delai: r.delai || '' });
        });
        data.tree.forEach(n => pushIssues('Structure du bâtiment', n.path, n.rows));
        (globalFiches || []).forEach(g => { if (g.gravity === 'red' || g.gravity === 'orange') { const ps = (g.nodes || []).map(nodePathLabel).filter(Boolean); data.issues.push({ gravity: g.gravity, section: 'Fiche globale ' + fgRef(g), place: vtbCountLabel(ps.length, 'élément', 'éléments') + ' : ' + ps.slice(0, 3).join(' ; ') + (ps.length > 3 ? ' …' : ''), critere: (g.objet ? g.objet + ' — ' : '') + g.critere, value: g.valeur, crit: g.crit || '' }); } });
        // Ordonnancement : criticité choisie par le visiteur (critique > important > moyen > peu important > non précisée), puis rouge avant orange.
        data.issues.sort((a, b) => (critRank(a.crit) - critRank(b.crit)) || (delaiRank(a.delai) - delaiRank(b.delai)) || (a.gravity === b.gravity ? 0 : a.gravity === 'red' ? -1 : 1));
        data.journal = (journal || []).slice();
        data.prep = prepSummary();
        data.globalFiches = (globalFiches || []).map(g => Object.assign({}, g, { paths: (g.nodes || []).map(nodePathLabel).filter(Boolean) }));
        for (const g of data.globalFiches) { g.ref = fgRef(g); g.photos = (await Promise.all((g.photos || []).map(getAnnotatedPhotoDataURL))).filter(Boolean); }
        data.nbNonObservable = 0;
        data.tree.forEach(n => n.rows.forEach(r => { if (r.gravity === 'grey') data.nbNonObservable++; }));

        // Compteur de photos (toutes sources)
        const countRows = rows => rows.reduce((s, r) => s + r.photos.length, 0);
        data.photoCount = data.tree.reduce((s, n) => s + countRows(n.rows) + n.photos.length, 0) + data.globalFiches.reduce((s, g) => s + g.photos.length, 0);
        return data;
    }

    // ============================================================
    // EXCEL — une ligne par critère du formulaire, photos en miniature sur la ligne
    // ============================================================
    async function buildWorkbook(wb, data, sizeOf) {
        wb.creator = 'Application VTB';
        wb.created = new Date();

        const THIN = { style: 'thin', color: { argb: 'FFDCDDE1' } };
        const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
        const NAVY = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF071F32' } };
        const BLUE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF354BCF' } };
        const LEVEL = {
            red:    { label: 'Non satisfaisant', fill: 'FFFFE3E5', font: 'FFB0102A' },
            orange: { label: 'À surveiller',     fill: 'FFFFF6CC', font: 'FF7A5C00' },
            green:  { label: 'Satisfaisant',     fill: 'FFE3F8E0', font: 'FF1B7A10' },
            grey:   { label: 'Non observable',   fill: 'FFF0F1F2', font: 'FF5F6B73' }
        };
        const THUMB_W = 130, THUMB_H = 100;      // pixels, miniature dans la cellule
        const PHOTO_COL_WIDTH = 20;              // ≈ 145 px
        const ROW_H_PHOTO = THUMB_H * 0.75 + 8;  // points

        const usedNames = new Set();
        const addSheet = (name) => {
            let n = name.replace(/[\\/*?:\[\]]/g, '').substring(0, 31);
            let k = 2; while (usedNames.has(n.toLowerCase())) n = n.substring(0, 28) + ' ' + (k++);
            usedNames.add(n.toLowerCase());
            return wb.addWorksheet(n);
        };
        const imgCache = new Map();
        const imgId = (b64) => {
            if (!imgCache.has(b64)) {
                let ext = (/^data:image\/(\w+)/.exec(b64) || [])[1] || 'jpeg';
                if (ext === 'jpg') ext = 'jpeg';
                imgCache.set(b64, wb.addImage({ base64: b64.split(',')[1], extension: ext }));
            }
            return imgCache.get(b64);
        };
        const gallery = []; // { title, photos }

        const titleBar = (ws, text, nCols) => {
            const r = ws.addRow([text]);
            if (nCols > 1) ws.mergeCells(1, 1, 1, nCols);
            r.height = 30;
            const c = r.getCell(1);
            c.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
            c.fill = NAVY;
            c.alignment = { vertical: 'middle', indent: 1 };
        };
        const headerRow = (ws, labels) => {
            const r = ws.addRow(labels);
            r.height = 22;
            r.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = BLUE; c.alignment = { vertical: 'middle', wrapText: true }; c.border = BORDER; });
            return r;
        };
        const styleCells = (row, band) => row.eachCell({ includeEmpty: true }, c => {
            c.alignment = { wrapText: true, vertical: 'top' };
            c.border = BORDER;
            if (band) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F8FA' } };
        });
        const levelStyle = (cell, gravity) => {
            const L = LEVEL[gravity]; if (!L) return;
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: L.fill } };
            cell.font = { bold: true, color: { argb: L.font } };
        };
        const placeThumbs = async (ws, photos, rowNumber, firstCol0) => {
            let k = 0;
            for (const p of photos) {
                const { w, h } = await sizeOf(p);
                const s = Math.min(THUMB_W / w, THUMB_H / h);
                ws.addImage(imgId(p), { tl: { col: firstCol0 + k + 0.04, row: rowNumber - 1 + 0.06 }, ext: { width: Math.round(w * s), height: Math.round(h * s) }, editAs: 'oneCell' });
                k++;
            }
        };

        // Feuille "une ligne par critère"
        // entries : { cells:[…], gravity, photos:[], band, galleryTitle }
        async function critSheet(name, title, cols, widths, stateIdx, entries) {
            const ws = addSheet(name);
            const nBase = cols.length + 1; // + colonne "Niveau"
            const maxPhotos = entries.reduce((m, e) => Math.max(m, (e.photos || []).length), 0);
            const nTotal = nBase + maxPhotos;
            titleBar(ws, title, nTotal);
            const headers = [...cols, 'Niveau'];
            for (let i = 1; i <= maxPhotos; i++) headers.push('Photo ' + i);
            headerRow(ws, headers);
            [...widths, 12].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
            for (let i = 0; i < maxPhotos; i++) ws.getColumn(nBase + 1 + i).width = PHOTO_COL_WIDTH;

            for (const e of entries) {
                const row = ws.addRow([...e.cells, e.gravity ? LEVEL[e.gravity].label : '']);
                styleCells(row, e.band);
                if (e.gravity) { levelStyle(row.getCell(stateIdx + 1), e.gravity); levelStyle(row.getCell(nBase), e.gravity); }
                if (e.bold) row.getCell(cols.length).font = { bold: true };
                if (e.photos && e.photos.length) {
                    row.height = ROW_H_PHOTO;
                    await placeThumbs(ws, e.photos, row.number, nBase);
                    gallery.push({ title: e.galleryTitle || e.cells.join(' — '), photos: e.photos });
                }
            }
            ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: nTotal } };
            ws.views = [{ state: 'frozen', ySplit: 2 }];
            ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
            return ws;
        }

        // ---- 1. Infos générales ----
        {
            const ws = addSheet('1. Infos Générales');
            titleBar(ws, 'RAPPORT DE VISITE VTB', 2);
            headerRow(ws, ['Champ', 'Valeur']);
            ws.getColumn(1).width = 30; ws.getColumn(2).width = 70;
            const g = data.general;
            const nbRed = data.issues.filter(i => i.gravity === 'red').length;
            const nbOrange = data.issues.filter(i => i.gravity === 'orange').length;
            const nbInaccessible = data.tree.filter(n => n.inaccessible).length;
            [['Établissement', g.etablissement], ['Code équipement', g.code], ['Adresse complète', g.adresse],
             ['Élément bâti visité', g.elementBati], ['Date de la visite', g.date], [vtbAgentsLabel(g.agents), g.agents],
             ['Direction gestionnaire', g.direction],
             ['Éléments non satisfaisants', nbRed], ['Éléments à surveiller', nbOrange], ['Éléments non observables', data.nbNonObservable],
             ['Locaux inaccessibles / non visités', nbInaccessible],
             ['Fiches globales (désordres récurrents)', data.globalFiches.length],
             ['Photos', data.photoCount], ['Plans annotés', data.plans.length]
            ].forEach(([k, v], i) => { const r = ws.addRow([k, v]); styleCells(r, i % 2 === 1); r.getCell(1).font = { bold: true }; r.getCell(2).alignment = { horizontal: 'left', vertical: 'top', wrapText: true }; });
        }

        // ---- Synthèse des désordres ----
        {
            const ws = addSheet('Synthèse désordres');
            titleBar(ws, 'Synthèse des désordres (triés par criticité puis délai)', 7);
            headerRow(ws, ['Criticité', 'Délai', 'Niveau', 'Section', 'Emplacement', 'Critère', 'Constat']);
            [16, 14, 12, 24, 36, 52, 26].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
            if (data.issues.length === 0) {
                const r = ws.addRow(['Aucun désordre relevé.']); r.getCell(1).font = { italic: true, color: { argb: 'FF95A5A6' } };
            }
            data.issues.forEach(i => {
                const r = ws.addRow([critLabel(i.crit), delaiLabel(i.delai), LEVEL[i.gravity].label, i.section, i.place, i.critere, i.value]);
                styleCells(r, false); r.getCell(1).font = { bold: true }; levelStyle(r.getCell(3), i.gravity); levelStyle(r.getCell(7), i.gravity);
            });
            if (data.issues.length) ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: 6 } };
            ws.views = [{ state: 'frozen', ySplit: 2 }];
        }

        // ---- Fiches globales (une ligne par fiche, gravité colorée, photos en miniature) ----
        {
            const gs = data.globalFiches.slice().sort((a, b) => critRank(a.crit) - critRank(b.crit) || (a.num || 0) - (b.num || 0));
            const entries = gs.map((g, i) => ({
                cells: [g.ref, critLabel(g.crit), g.objet, g.critere, g.valeur, (g.nodes || []).length, (g.paths || []).join(' ; ') + (g.note ? ' — Remarque : ' + g.note : '')],
                gravity: g.gravity, photos: g.photos, band: i % 2 === 1, galleryTitle: g.ref + ' — ' + g.critere
            }));
            if (!entries.length) entries.push({ cells: ['Aucune fiche globale.', '', '', '', '', '', ''], band: false });
            await critSheet('Fiches globales', 'Fiches globales (désordres récurrents) — saisis une fois, appliqués à plusieurs éléments',
                ['Réf.', 'Criticité', 'Objet', 'Critère', 'Constat', 'Nb éléments', 'Éléments concernés / remarque'], [9, 14, 24, 42, 26, 12, 70], 4, entries);
        }

        // ---- Journal d'actions horodaté ----
        {
            const ws = addSheet("Journal d'actions");
            titleBar(ws, "Journal d'actions horodaté", 4);
            headerRow(ws, ['Date et heure', 'Action', 'Emplacement', 'Détail']);
            [20, 30, 44, 60].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
            if (!data.journal.length) {
                const r = ws.addRow(['Aucune action enregistrée.']); r.getCell(1).font = { italic: true, color: { argb: 'FF95A5A6' } };
            }
            data.journal.forEach(j => {
                const r = ws.addRow([new Date(j.ts).toLocaleString('fr-FR'), ACTION_LABELS[j.type] || j.type, j.label || '', j.detail || '']);
                styleCells(r, false);
            });
            ws.views = [{ state: 'frozen', ySplit: 2 }];
        }

        // ---- 2. Plans ----
        {
            const ws = addSheet('2. Plans');
            titleBar(ws, 'Plans et localisations', 2);
            ws.getColumn(1).width = 10; ws.getColumn(2).width = 100;
            if (data.plans.length === 0) {
                const r = ws.addRow(['Aucun plan importé.']); r.getCell(1).font = { italic: true, color: { argb: 'FF95A5A6' } };
            }
            for (const plan of data.plans) {
                ws.addRow([]);
                const t = ws.addRow(['Plan : ' + plan.name]);
                ws.mergeCells(t.number, 1, t.number, 2);
                t.getCell(1).font = { bold: true, size: 12, color: { argb: 'FF354BCF' } };
                const { w, h } = await sizeOf(plan.image);
                const s = Math.min(780 / w, 1);
                const W = Math.round(w * s), H = Math.round(h * s);
                ws.addImage(imgId(plan.image), { tl: { col: 0, row: t.number }, ext: { width: W, height: H }, editAs: 'oneCell' });
                for (let i = 0; i < Math.ceil(H / 20) + 1; i++) ws.addRow([]);
                if (plan.markers.length) {
                    headerRow(ws, ['N°', 'Description']);
                    plan.markers.forEach(m => {
                        const r = ws.addRow([m.num, m.text]);
                        styleCells(r, false);
                        r.getCell(1).alignment = { horizontal: 'center', vertical: 'top' };
                        r.getCell(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
                        r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + String(m.color).replace('#', '').toUpperCase().padStart(6, '0').slice(0, 6) } };
                    });
                }
            }
        }

        // ---- 3. Structure du bâtiment (arborescence) ----
        {
            const entries = [];
            data.tree.forEach((n, ni) => {
                const band = ni % 2 === 1;
                n.rows.filter(r => r.value !== '' || r.photos.length).forEach(r => entries.push({ cells: [n.path, n.type, r.cat, r.critere, r.value + (r.lien ? ' - Lien : ' + r.lien : '')], gravity: r.gravity, photos: r.photos, band, galleryTitle: `${n.path} — ${r.critere}` }));
                if (n.obs) entries.push({ cells: [n.path, n.type, 'Observation', 'Observation générale', n.obs], band, bold: false });
                if (n.photos.length) entries.push({ cells: [n.path, n.type, 'Photos', 'Photos générales', vtbCountLabel(n.photos.length, 'photo', 'photos')], photos: n.photos, band, galleryTitle: `${n.path} — Photos générales` });
                (n.globals || []).forEach(gf => entries.push({ cells: [n.path, n.type, 'Fiche globale ' + gf.ref, gf.objet + ' — ' + gf.critere, gf.valeur], gravity: gf.gravity, band }));
                // Un local "inaccessible" n'a souvent aucune ligne (aucun critère rempli) : sans cette
                // entrée dédiée, il serait absent du rapport — indiscernable d'un local jamais visité.
                if (n.inaccessible) entries.push({ cells: [n.path, n.type, 'Accessibilité', 'Local inaccessible / non visité', n.inaccessibleMotif || '(motif non précisé)'], band, bold: true });
            });
            if (entries.length === 0) entries.push({ cells: ['Aucun élément dans l\'arborescence', '', '', '', ''], band: false });
            await critSheet('3. Structure du bâtiment', 'Structure du bâtiment — une ligne par critère renseigné', ['Emplacement', 'Type', 'Catégorie', 'Critère', 'État'], [34, 14, 28, 52, 26], 4, entries);
        }

        // ---- 4. Bilan ----
        {
            const ws = addSheet('4. Bilan');
            titleBar(ws, 'Bilan et plan d\'actions', 3);
            ws.addRow([]);
            [[vtbAgentsLabel(data.inspecteur).replace('Agent', 'Visiteur'), data.inspecteur], ['Signature / Initiales', data.signature]].forEach(([k, v]) => {
                const r = ws.addRow([k, v]); styleCells(r, false); r.getCell(1).font = { bold: true };
            });
        }

        // ---- Galerie plein format ----
        if (gallery.length > 0) {
            const ws = addSheet('Toutes les photos');
            ws.getColumn(1).width = 110;
            titleBar(ws, 'Toutes les photos (taille réelle)', 1);
            for (const grp of gallery) {
                for (let i = 0; i < grp.photos.length; i++) {
                    const t = ws.addRow([grp.title + (grp.photos.length > 1 ? ` (${i + 1}/${grp.photos.length})` : '')]);
                    t.font = { bold: true, color: { argb: 'FF071F32' } };
                    t.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9ECFA' } };
                    const { w, h } = await sizeOf(grp.photos[i]);
                    const s = Math.min(760 / w, 520 / h, 1);
                    const W = Math.round(w * s), H = Math.round(h * s);
                    ws.addImage(imgId(grp.photos[i]), { tl: { col: 0, row: t.number }, ext: { width: W, height: H }, editAs: 'oneCell' });
                    for (let k = 0; k < Math.ceil(H / 20) + 1; k++) ws.addRow([]);
                }
            }
        }
        return wb;
    }

    async function exportExcel() {
        logAction('export_excel');
        saveData();
        try {
            const data = await collectReportData();
            const wb = new ExcelJS.Workbook();
            await buildWorkbook(wb, data, getNaturalSize);
            const buffer = await wb.xlsx.writeBuffer();
            const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `Visite_VTB_${currentInspectionId || 'Export'}.xlsx`;
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
        } catch (err) {
            showToast("Erreur lors de la génération du fichier Excel (voir la console). Si ExcelJS n'est pas chargé, vérifiez la connexion.", "error");
            console.error(err);
        }
    }

    // ============================================================
    // PDF — mise en page "rapport" : bandeau, tableaux bleus, texte vectoriel
    // (jsPDF + jspdf-autotable). Le texte reste sélectionnable, les tableaux
    // se paginent proprement avec en-tête répété.
    // ============================================================
    function pdfSafe(s) {
        // Police standard PDF (WinAnsi) : on retire ce qu'elle ne sait pas afficher (emojis, etc.)
        return String(s == null ? '' : s).replace(/[^\u0020-\u00FF\u0152\u0153\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u20AC\n]/g, '');
    }
    function hexToRgb(hex) {
        const h = String(hex || '#071F32').replace('#', '');
        const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h.padEnd(6, '0').slice(0, 6), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }

    function buildPdf(doc, data, auto) {
        const PW = 595.28, PH = 841.89, ML = 40, MR = 40, CW = PW - ML - MR, BOTTOM = 55, TOP = 50;
        const NAVY = [7, 31, 50], BLUE = [53, 75, 207], GREY = [90, 90, 90];
        const GCOL = { red: [176, 16, 42], orange: [122, 92, 0], green: [27, 122, 16], grey: [95, 107, 115] };
        const GLABEL = { red: 'Non satisfaisant', orange: 'À surveiller', green: 'Satisfaisant', grey: 'Non observable' };
        const T = pdfSafe;
        const g = data.general;
        let y = 0, sec = 0;

        const newPage = () => { doc.addPage(); y = TOP; };
        const ensure = (h) => { if (y + h > PH - BOTTOM) newPage(); };
        const fmt = (src) => /^data:image\/png/.test(src) ? 'PNG' : 'JPEG';

        function h2(text) {
            ensure(80); y += 16;
            doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...NAVY);
            doc.text(T(text), ML, y + 12); y += 28;
        }
        function h3(text) {
            ensure(70);
            doc.setFont('helvetica', 'bold'); doc.setFontSize(11.5); doc.setTextColor(...BLUE);
            doc.text(doc.splitTextToSize(T(text), CW), ML, y + 10); y += 22;
        }
        function para(text, italic) {
            doc.setFont('helvetica', italic ? 'italic' : 'normal'); doc.setFontSize(9); doc.setTextColor(...GREY);
            const lines = doc.splitTextToSize(T(text), CW);
            ensure(lines.length * 12 + 6);
            doc.text(lines, ML, y + 9); y += lines.length * 12 + 8;
        }
        function table(head, body, columnStyles, opts) {
            auto(Object.assign({
                startY: y, head: head ? [head] : undefined, body, theme: 'plain',
                margin: { left: ML, right: MR, top: TOP, bottom: BOTTOM },
                styles: { font: 'helvetica', fontSize: 8.5, cellPadding: { top: 5, bottom: 5, left: 6, right: 6 }, textColor: [70, 70, 70], overflow: 'linebreak', valign: 'middle' },
                headStyles: { fillColor: BLUE, textColor: [255, 255, 255], fontStyle: 'bold' },
                alternateRowStyles: { fillColor: [245, 245, 245] },
                columnStyles: columnStyles || {},
                rowPageBreak: 'avoid'
            }, opts || {}));
            y = doc.lastAutoTable.finalY + 14;
        }
        function photoGrid(items) {
            if (!items.length) return;
            ensure(40);
            doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...NAVY);
            doc.text('Photos', ML, y + 9); y += 16;
            const cols = 3, gap = 10, cw = (CW - gap * (cols - 1)) / cols, maxH = 120, capH = 22;
            for (let i = 0; i < items.length; i += cols) {
                ensure(maxH + capH + 8);
                items.slice(i, i + cols).forEach((it, k) => {
                    const p = doc.getImageProperties(it.src);
                    let w = cw, h = w * p.height / p.width;
                    if (h > maxH) { h = maxH; w = h * p.width / p.height; }
                    const x = ML + k * (cw + gap);
                    doc.addImage(it.src, fmt(it.src), x, y, w, h);
                    doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...GREY);
                    doc.text(doc.splitTextToSize(T(it.caption), cw).slice(0, 2), x, y + maxH + 9);
                });
                y += maxH + capH + 6;
            }
            y += 6;
        }
        // Fiche = sous-titre + tableau Élément | Critères | État (+ observation + photos)
        function entity(label, rows, obs, photos, inaccessible, inaccessibleMotif, globals, ras) {
            h3(label);
            if (inaccessible) {
                doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5); doc.setTextColor(...GCOL.orange);
                const lines = doc.splitTextToSize(T('Local inaccessible / non visité' + (inaccessibleMotif ? ' — ' + inaccessibleMotif : '')), CW);
                ensure(lines.length * 12 + 10);
                doc.text(lines, ML, y + 9); y += lines.length * 12 + 10;
                return;
            }
            const hasPhotos = photos.length > 0 || rows.some(r => r.photos.length > 0);
            if (!rows.some(r => r.value !== '') && !obs && !hasPhotos && !(globals && globals.length)) { para(ras ? 'RAS : aucun désordre significatif relevé.' : 'Aucune donnée saisie.', true); return; }
            // PDF : seuls les critères renseignés sont listés (la catégorie est réaffichée sur la 1re ligne gardée de chaque groupe)
            let lastCat = null;
            const filled = rows.filter(r => r.value !== '').map(r => { const x = Object.assign({}, r, { catStart: r.cat !== lastCat }); lastCat = r.cat; return x; });
            const body = filled.map(r => [
                { content: r.catStart ? T(r.cat) : '', styles: { fontStyle: 'bold', textColor: [60, 60, 60] } },
                T(r.critere),
                r.value === '' ? '' : { content: T(r.value + (r.lien ? ' - Lien : ' + r.lien : '')), styles: r.gravity ? { fontStyle: 'bold', textColor: GCOL[r.gravity] } : {} }
            ]);
            if (obs) body.push([{ content: 'Observation', styles: { fontStyle: 'bold', textColor: [60, 60, 60] } }, { content: T(obs), colSpan: 2 }]);
            (globals || []).forEach(gf => body.push([{ content: 'Fiche globale ' + gf.ref, styles: { fontStyle: 'bold', textColor: [60, 60, 60] } }, T(gf.objet + ' — ' + gf.critere), { content: T(gf.valeur), styles: { fontStyle: 'bold', textColor: GCOL[gf.gravity] || [60, 60, 60] } }]));
            if (body.length) table(['Élément', 'Critères', 'État'], body, { 0: { cellWidth: 120 }, 2: { cellWidth: 115 } });
            const items = [];
            rows.forEach(r => r.photos.forEach(p => items.push({ src: p, caption: r.critere })));
            photos.forEach(p => items.push({ src: p, caption: 'Photo générale' }));
            photoGrid(items);
        }

        // ---------- Bandeau + en-tête ----------
        doc.setFillColor(...NAVY); doc.rect(0, 0, PW, 83, 'F');
        doc.setFont('helvetica', 'bold'); doc.setFontSize(21); doc.setTextColor(255, 255, 255);
        doc.text("RAPPORT DE VISITE VTB", ML, 51);
        y = 112;
        doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(30, 30, 30);
        [`Établissement : ${g.etablissement || 'Non renseigné'} (Code : ${g.code || '-'})`,
         `Adresse : ${g.adresse || '-'}`,
         `Date de visite : ${g.date || '-'} | ${vtbAgentsLabel(g.agents)} : ${g.agents || ''}`
        ].forEach(l => { doc.text(T(l), ML, y); y += 16; });
        doc.setDrawColor(0, 0, 0); doc.setLineWidth(0.6); doc.line(ML, y - 4, PW - MR, y - 4);
        y += 6;

        // ---------- 1. Infos générales ----------
        h2(`${++sec}. Infos Générales`);
        const nbRed = data.issues.filter(i => i.gravity === 'red').length;
        const nbOrange = data.issues.filter(i => i.gravity === 'orange').length;
        const nbInaccessible = data.tree.filter(n => n.inaccessible).length;
        table(['Élément', 'Critères', 'Constat'], [
            ['Établissement', 'Nom / désignation', T(g.etablissement)],
            ['', 'Code équipement', T(g.code)],
            ['', 'Adresse complète', T(g.adresse)],
            ['', 'Élément bâti visité', T(g.elementBati)],
            ['Visite', 'Date de la visite', T(g.date)],
            ['', vtbAgentsLabel(g.agents), T(g.agents)],
            ['', 'Direction gestionnaire', T(g.direction)],
            ...(data.prep ? [['', 'Préconisations pour la visite', T(data.prep)]] : []),
            ['Bilan chiffré', 'Éléments non satisfaisants', String(nbRed)],
            ['', 'Éléments à surveiller', String(nbOrange)],
            ['', 'Éléments non observables', String(data.nbNonObservable)],
            ['', 'Locaux inaccessibles / non visités', String(nbInaccessible)],
            ['', 'Fiches globales (désordres récurrents)', String(data.globalFiches.length)],
            ['', 'Photos / plans annotés', `${data.photoCount} / ${data.plans.length}`]
        ].map(r => [{ content: r[0], styles: { fontStyle: 'bold', textColor: [60, 60, 60] } }, r[1], r[2]]),
        { 0: { cellWidth: 120 }, 2: { cellWidth: 175 } });


        // ---------- Préconisations et fiches globales ----------
        if (data.globalFiches && data.globalFiches.length) {
            h2(`${++sec}. Fiches globales (désordres récurrents)`);
            const gs = data.globalFiches.slice().sort((a, b) => critRank(a.crit) - critRank(b.crit) || (a.num || 0) - (b.num || 0));
            table(['Réf.', 'Criticité', 'Objet / critère', 'Constat', 'Éléments concernés'],
                gs.map(g => [
                    { content: T(g.ref), styles: { fontStyle: 'bold' } },
                    { content: T(critLabel(g.crit)), styles: { fontStyle: 'bold' } },
                    T(g.objet + ' — ' + g.critere),
                    { content: T(g.valeur), styles: { fontStyle: 'bold', textColor: GCOL[g.gravity] || [60, 60, 60] } },
                    T(vtbCountLabel((g.nodes || []).length, 'élément', 'éléments') + ' : ' + (g.paths || []).join(' ; ') + (g.note ? ' — Remarque : ' + g.note : ''))]),
                { 0: { cellWidth: 42 }, 1: { cellWidth: 55 }, 3: { cellWidth: 75 } });
            gs.forEach(g => { if (g.photos && g.photos.length) { h3(g.ref + ' — photos'); photoGrid(g.photos.map(p => ({ src: p, caption: g.ref + ' ' + g.critere }))); } });
        }

        // ---------- Structure du bâtiment (arborescence) ----------
        h2(`${++sec}. Structure du bâtiment`);
        const shownTree = data.tree.filter(nodeHasContent), omittedTree = data.tree.length - shownTree.length;
        if (shownTree.length === 0) para('Aucun élément renseigné dans l\'arborescence.', true);
        else if (omittedTree) para(`${omittedTree} élément${omittedTree > 1 ? 's' : ''} sans saisie non repris dans ce rapport.`, true);
        shownTree.forEach((n, i) => entity(`${sec}.${i + 1} ${n.path} (${n.type})`, n.rows, n.obs, n.photos, n.inaccessible, n.inaccessibleMotif, n.globals, n.ras));

        // ---------- Bilan : anomalies et mesures à prendre, classées par urgence ----------
        h2(`${++sec}. Bilan et plan d'actions`);
        if (!data.issues.length) {
            para('Aucune anomalie ni point de vigilance relevé.', true);
        } else {
            const prio = topPriorities(data.issues, 5);
            h3(`Priorités d'intervention (${prio.length} sur ${data.issues.length} désordre${data.issues.length > 1 ? 's' : ''})`);
            table(['N°', 'Délai', 'Importance', 'Emplacement - constat'], prio.map((it, n) => [
                'P' + (n + 1), T(it.delai ? delaiLabel(it.delai) : 'À préciser'),
                { content: T(critLabel(it.crit)), styles: { fontStyle: 'bold', textColor: GCOL[it.gravity] || [60, 60, 60] } },
                T(`${it.section} - ${it.place} : ${it.critere} : ${it.value}`)
            ]), { 0: { cellWidth: 30 }, 1: { cellWidth: 110 }, 2: { cellWidth: 70 } });
            const DK = DELAIS_ALL.map(d => d.k);
            [['conservatoire', 'Mesures conservatoires'], ['immediat', 'Interventions d\'urgence (immédiat)'], ['1mois', 'Court terme : sous 1 mois'], ['6mois', 'Court terme : sous 6 mois'], ['moyen', 'Moyen terme : N+1 / N+2'], ['planifie', 'Planifié'], ['long', 'Long terme : N+3 à N+10'], ['', 'Délai d\'intervention non précisé']].forEach(([k, titre]) => {
                const list = data.issues.filter(i => (DK.includes(i.delai) ? i.delai : '') === k);
                if (!list.length) return;
                h3(`${titre} (${list.length})`);
                table(['Importance', 'Emplacement', 'Anomalie / constat'],
                    list.map(i => [
                        { content: T(critLabel(i.crit)), styles: { fontStyle: 'bold', textColor: GCOL[i.gravity] || [60, 60, 60] } },
                        T(`${i.section} - ${i.place}`),
                        T(`${i.critere} : ${i.value}`)
                    ]),
                    { 0: { cellWidth: 70 }, 1: { cellWidth: 150 } });
            });
        }
        table(['Validation', '', ''], [
            [{ content: vtbAgentsLabel(data.inspecteur).replace('Agent visiteur', 'Visiteur').replace('Agents visiteurs', 'Visiteurs'), styles: { fontStyle: 'bold', textColor: [60, 60, 60] } }, { content: T(data.inspecteur), colSpan: 2 }],
            [{ content: 'Signature / Initiales', styles: { fontStyle: 'bold', textColor: [60, 60, 60] } }, { content: T(data.signature), colSpan: 2 }]
        ], { 0: { cellWidth: 140 } });

        // ---------- Plans ----------
        for (const plan of data.plans) {
            newPage();
            doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(...NAVY);
            doc.text('PLANS ET LOCALISATIONS', ML, y + 14); y += 44;
            doc.setFontSize(11);
            doc.text(doc.splitTextToSize(T('Plan : ' + plan.name), CW), ML, y); y += 22;
            const p = doc.getImageProperties(plan.image);
            let w = CW, h = w * p.height / p.width;
            if (h > 500) { h = 500; w = h * p.width / p.height; }
            doc.addImage(plan.image, fmt(plan.image), ML, y, w, h);
            y += h + 14;
            if (plan.markers.length) {
                table(['N°', 'Description'],
                    plan.markers.map(m => [{ content: String(m.num), styles: { halign: 'center', fontStyle: 'bold', textColor: [255, 255, 255], fillColor: hexToRgb(m.color) } }, T(m.text)]),
                    { 0: { cellWidth: 40 } });
            }
        }

        // ---------- Pied de page ----------
        const n = doc.getNumberOfPages();
        for (let i = 1; i <= n; i++) {
            doc.setPage(i);
            doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(140, 140, 140);
            doc.text(T(g.etablissement || 'Visite VTB'), ML, PH - 24);
            doc.text(`Page ${i} / ${n}`, PW - MR, PH - 24, { align: 'right' });
        }
        return doc;
    }

    async function exportPDF() {
        logAction('export_pdf');
        saveData();
        if (!window.jspdf || !window.jspdf.jsPDF) {
            showToast("La librairie jsPDF n'est pas chargée. Vérifiez votre connexion.", "error");
            return;
        }
        try {
            const doc = new window.jspdf.jsPDF({ unit: 'pt', format: 'a4' });
            let auto;
            if (typeof doc.autoTable === 'function') auto = (o) => doc.autoTable(o);
            else if (typeof window.jspdf.autoTable === 'function') auto = (o) => window.jspdf.autoTable(doc, o);
            else { showToast("Le plugin jspdf-autotable n'est pas chargé. Vérifiez votre connexion.", "error"); return; }
            const data = await collectReportData();
            buildPdf(doc, data, auto);
            doc.save(`Rapport_VTB_${currentInspectionId || 'export'}.pdf`);
        } catch (err) {
            showToast("Erreur lors de la génération du PDF (voir la console).", "error");
            console.error(err);
        }
    }

    
// ============================================================
// MODE VISITE GUIDÉE — couche additive. Lit/écrit les MÊMES données que le formulaire
// (structureTree / nodeData). La structure (niveaux, locaux) se construit à l'étape 3 « Structure du bâtiment » ;
// le mode guidé ne propose que des ajouts rapides (local, cage d'escalier) dans le niveau courant.
// Un local "RAS" est marqué fields.visite_ras='oui'. Les photos vont dans nodeData[id].photos
// (les mêmes que « Photos » de la fiche du local).
// ============================================================
        // Migration des anciennes arborescences de visite
    function migrateLegacyTree(tree, fields) { if(!tree||tree.type!=='batiment')return; const direct=(tree.children||[]).filter(n=>['etage','cave','exterieur'].includes(n.type)); if(!direct.length)return; let labels=Array.isArray(fields.element_bati_lib)?fields.element_bati_lib:[fields.element_bati_lib]; let ids=[]; try{ids=JSON.parse(fields.element_bati_id||'[]');}catch(e){ids=fields.element_bati_id?[fields.element_bati_id]:[];} if(!Array.isArray(ids))ids=[ids]; const eb={id:'n'+Date.now()+'legacy',type:'eb',label:labels.filter(Boolean).join(', ')||'Élément bâti',dataId:ids.join(','),collapsed:false,children:direct}; tree.children=(tree.children||[]).filter(n=>!direct.includes(n)); tree.children.unshift(eb); }

const gv = (function () {
    const $ = id => document.getElementById(id);
    const esc = s => escapeHtml(String(s == null ? '' : s));
    const attr = s => esc(s).replace(/"/g, '&quot;');

    const S = { planVisible: false, screen: 'niveau', niv: null, loc: null, pend: [], noPhoto: false, cat: null, crit: null, opt: null, note: '', last: null, saved: null, lien: null, lienOpen: false, lienList: [], delai: null };
    let snT = null;

    const pkey = () => 'vtb_gv_' + currentInspectionId;
    function persist() { try { localStorage.setItem(pkey(), JSON.stringify({ niv: S.niv })); } catch (e) {} }
    function restore() { try { return JSON.parse(localStorage.getItem(pkey()) || 'null'); } catch (e) { return null; } }

    const levels = () => collectSurveyNodes();
    // Le niveau lui-même + TOUS ses sous-éléments à n'importe quelle profondeur (ordre de l'arbre).
    // _path : chemin des parents de chaque élément (affichage « Pièce 1 › Local 2 »), sans toucher aux données.
    const _path = new Map();
    const items = lv => {
        const out = [lv]; _path.set(lv.id, '');
        (function walk(n, p) { (n.children || []).forEach(c => { out.push(c); _path.set(c.id, p); walk(c, p ? p + ' › ' + c.label : c.label); }); })(lv, '');
        return out;
    };
    const nm = (lv, n) => {
        if (n.id === lv.id) return n.label + ' (général)';
        const path = _path.get(n.id) || '';
        // Les scènes d'observation doivent rester rattachées visuellement au local qui les contient.
        if (n.type === 'exterieur') {
            const local = gvAncestorLabel(n, ['zone', 'escalier']);
            if (local) return local + ' — ' + n.label;
        }
        return (path ? path + ' › ' : '') + n.label;
    };
    const done = n => nodeHasData(n.id);
    function refresh() { _gravCache = new Map(); saveData(); renderTree(); }
    function nd(id) { return nodeData[id] || (nodeData[id] = { fields: {}, photos: [] }); }
    function status(n) {
        const g = nodeGravity(n);
        if (g === 'red') return '🔴';
        if (g === 'orange') return '🟠';
        const f = ((nodeData[n.id] || {}).fields) || {};
        if (f.visite_inaccessible) return '🚫';
        if (f.visite_ras) return '✅';
        if (globalFiches.some(g => (g.nodes || []).includes(n.id))) return '🔁';
        return done(n) ? '✔' : '⚪';
    }
    function nextTodo(lv, fromId) { // prochain local non traité (cyclique), null si tout est vu
        const l = items(lv), i = Math.max(0, l.findIndex(n => n.id === fromId));
        for (let k = 1; k <= l.length; k++) { const n = l[(i + k) % l.length]; if (!done(n)) return n.id; }
        return null;
    }
    function stats() {
        let seen = 0, an = 0;
        levels().forEach(lv => items(lv).forEach(n => { if (done(n)) seen++; if (nodeGravity(n)) an++; }));
        return { seen, an };
    }
    function groups() {
        const node = findNode(S.loc), f = (nodeData[S.loc] || {}).fields || {};
        return groupCriteria(templateForType(node.type).criteria)
            .filter(g => !(OPTIONAL_CATEGORIES.includes(g.cat) && f[catSlug(g.cat)] === 'non'));
    }
    const curCrit = () => { const g = groups()[S.cat]; return g ? g.items[S.crit] : null; };

    function disorders() { // tous les désordres déjà saisis (critique / vigilance), pour pouvoir les relier
        const out = [];
        levels().forEach(lv => items(lv).forEach(n => {
            const f = ((nodeData[n.id] || {}).fields) || {};
            groupCriteria(templateForType(n.type).criteria).forEach(g => g.items.forEach(c => {
                const v = String(f[c.name] == null ? '' : f[c.name]).trim();
                const gr = c.options ? gravityOf(c, v) : (v ? 'orange' : null);
                if (gr === 'red' || gr === 'orange') out.push({ node: n.id, field: c.name, label: nm(lv, n) + ' › ' + c.critere + ' : ' + v });
            }));
        }));
        return out;
    }
    function lienUI() {
        const c = curCrit();
        let h = '<label class="gv-lab">🔗 Lié à un autre désordre (facultatif)</label>';
        if (S.lien) {
            h += '<div class="gv-prep">' + esc(lienTarget(S.lien) || '(désordre introuvable)') + '</div><div class="gv-chips">'
               + Object.keys(LIEN_REL).map(k => `<button type="button" class="gv-chip ${S.lien.r === k ? 'on' : ''}" onclick="gv.setRel('${k}')">${esc(LIEN_REL[k])}</button>`).join('')
               + '</div><button type="button" class="gv-link" onclick="gv.clearLien()">✖ Retirer le lien</button>';
        } else if (S.lienOpen) {
            S.lienList = disorders().filter(d => !(d.node === S.loc && d.field === c.name));
            h += S.lienList.length
                ? S.lienList.map((d, i) => `<button type="button" class="gv-crit" onclick="gv.pickLien(${i})">${esc(d.label)}</button>`).join('')
                : '<p style="color:var(--text-muted)">Aucun autre désordre enregistré pour le moment.</p>';
            h += '<button type="button" class="gv-link" onclick="gv.closeLien()">Fermer</button>';
        } else {
            h += '<button type="button" class="gv-btn gv-dark" onclick="gv.openLien()">🔗 Lier à un désordre déjà saisi</button>';
        }
        return h;
    }

    function bar() {
        const site = ($('f_etablissement').value || '').trim() || 'Site non défini';
        const lv = S.niv ? findNode(S.niv) : null, n = S.loc ? findNode(S.loc) : null;
        let h = `<span class="gv-c" onclick="gv.crumb('site')">${esc(site)}</span>`;
        if (lv) h += `<span class="gv-sep">›</span><span class="gv-c" onclick="gv.crumb('niv')">${esc(lv.label)}</span>`;
        if (lv && n && n.id !== lv.id) h += `<span class="gv-sep">›</span><span><b>${esc(nm(lv, n))}</b></span>`;
        $('gvCrumb').innerHTML = h;
        const nivBtn = $('gvNiv'); if (nivBtn) nivBtn.style.display = S.niv ? '' : 'none';
        const s = stats(); $('gvStat').textContent = `${s.seen} vus · ${s.an} ⚠️`;
    }
    function render(reset) {
        const b = $('gvBody'), t = b.scrollTop;
        b.innerHTML = { niveau: vNiveau, local: vLocal, anom: vAnom, suite: vSuite }[S.screen]();
        b.scrollTop = reset ? 0 : t;
        bar();
        const foot = $('gvFoot'); if (foot) foot.style.display = (S.screen === 'anom' || (S.screen === 'local' && S.planVisible)) ? 'flex' : 'none';
        if (S.screen === 'anom') { thumbs(); requestAnimationFrame(() => { try { planResetView(); } catch (e) {} }); }
    }
    function go(s) { hideSnack(); S.screen = s; render(true); }
    const globalBtn = () => '<button type="button" class="gv-btn gv-global" onclick="gv.global()">🔁 Nouvelle fiche globale (désordre qui se répète)' + (globalFiches.length ? ' <small>(' + globalFiches.length + ' déjà créée' + (globalFiches.length > 1 ? 's' : '') + ')</small>' : '') + '</button>' + (globalFiches.length ? '<button type="button" class="gv-link" onclick="openGlobalList()">🔎 Retrouver / modifier les fiches globales</button>' : '');
    const editLink = '<button type="button" class="gv-link" onclick="gv.editStructure()">✏️ Ajouter / modifier des locaux (structure du bâtiment)</button>';

    function gvAncestorLabel(node, types) {
        let result = null;
        function walk(current, ancestors) {
            if (!current || result) return;
            if (current.id === node.id) {
                for (let i = ancestors.length - 1; i >= 0; i--) {
                    if (types.includes(ancestors[i].type)) { result = ancestors[i].label; break; }
                }
                return;
            }
            (current.children || []).forEach(child => walk(child, ancestors.concat(current)));
        }
        walk(structureTree || defaultTree(), []);
        return result;
    }
    function gvLevelLabel(level) {
        const owner = gvAncestorLabel(level, ['eb', 'ae']);
        return owner ? owner + ' — ' + level.label : level.label;
    }
    function gvSceneLabel(scene) {
        const local = gvAncestorLabel(scene, ['zone', 'escalier']);
        return local ? local + ' — ' + scene.label : scene.label;
    }
    function vNiveau() {
        let h = '<h2 class="gv-h">Où êtes-vous ?</h2>';
        const prep = prepSummary(); if (prep) h += '<div class="gv-prep">🧰 <b>À prévoir :</b> ' + esc(prep) + '</div>';
        levels().forEach(n => {
            const l = items(n), k = l.filter(done).length;
            h += `<button type="button" class="gv-btn gv-dark" onclick="gv.pickNiv('${n.id}')">${TYPE_ICONS[n.type]} ${esc(gvLevelLabel(n))} <small>(${k}/${l.length} vus)</small></button>`;
        });
        h += globalBtn();
        return h + editLink;
    }
    function vLocal() {
        const lv = findNode(S.niv), l = items(lv);
        const seen = l.filter(done).length, total = l.length, pct = total ? Math.round(seen / total * 100) : 0;
        let h = `<h2 class="gv-h">${TYPE_ICONS[lv.type]} ${esc(lv.label)} — quel local ?</h2>`;
        h += `<div class="gv-progress"><div class="gv-progress-bar" style="width:${pct}%"></div></div><div class="gv-progress-label">${seen}/${total} locaux vus</div>`;
        h += '<div class="gv-chips">' + l.map(n =>
            `<button type="button" class="gv-chip ${S.loc === n.id ? 'on' : ''} ${done(n) ? '' : 'gv-todo'}" onclick="gv.pickLoc('${n.id}')">${status(n)} ${esc(nm(lv, n))}</button>`).join('') + '</div>';
        if (l.every(done)) h += '<p style="color:var(--success-text);font-weight:700">✅ Tout ce niveau a été vu.</p>';
        if (S.resume && S.resume !== S.loc && findNode(S.resume)) h += `<button type="button" class="gv-btn gv-dark" onclick="gv.pickLoc('${S.resume}')">↩ Reprendre : ${esc(nm(lv, findNode(S.resume)))}</button>`;
        const dis = S.loc ? '' : 'disabled';
        h += `<button type="button" class="gv-btn gv-ok" ${dis} onclick="gv.ras()">✔ Aucun désordre significatif (RAS)</button>`;
        h += `<button type="button" class="gv-btn gv-warn" ${dis} onclick="gv.inaccessible()">🚫 Local inaccessible / non visité</button>`;
        h += `<div class="gv-split">` + `<button type="button" class="gv-btn gv-ko" ${dis} onclick="gv.anom()">⚠️ Signaler une anomalie / Désordre</button>` + `<label class="gv-btn gv-ko gv-cam" style="${S.loc ? 'cursor:pointer' : 'opacity:.5;pointer-events:none'}" aria-label="Photo rapide">📷` + `<input type="file" accept="image/*" capture="environment" style="display:none" ${dis} onchange="gv.quickPhoto(this)"></label></div>`;
        h += globalBtn();
        h += `<button type="button" id="gvShowPlanBtn" class="gv-link" onclick="gv.showPlan()">${S.planVisible ? "🗺️ Masquer le plan" : "🗺️ Afficher le plan"}</button>`; if (!S.loc) h += '<p style="color:var(--text-muted);text-align:center">Touchez le local ci-dessus pour l\'évaluer.</p>';
        h += '<button type="button" class="gv-link" onclick="gv.crumb(\'niv\')">🏬 Changer de niveau</button>' + editLink;
        return h;
    }
    function vAnom() {
        const node = findNode(S.loc), gs = groups(), reveal = S.pend.length || S.noPhoto;
        let h = `<h2 class="gv-h">⚠️ Anomalie — ${esc(node.label)}</h2>`;
        h += `<label class="gv-btn ${S.pend.length ? 'gv-sec' : 'gv-ko'}" style="cursor:pointer">📷 ${S.pend.length ? 'Ajouter une photo' : 'Prendre une photo'}` +
            '<input type="file" accept="image/*" capture="environment" style="display:none" onchange="gv.photo(this)"></label><div class="gv-thumbs" id="gvThumbs"></div>';
        if (!reveal) {
            h += '<button type="button" class="gv-link" onclick="gv.noPhoto()">Continuer sans photo</button>';
        } else {
            h += '<label class="gv-lab">Élément concerné</label><div class="gv-chips">' + gs.map((g, i) =>
                `<button type="button" class="gv-chip ${S.cat === i ? 'on' : ''}" onclick="gv.pickCat(${i})">${esc(g.cat)}</button>`).join('') + '</div>';
            if (S.cat != null) {
                h += '<label class="gv-lab">Critère</label>' + gs[S.cat].items.map((c, j) =>
                    `<button type="button" class="gv-crit ${S.crit === j ? 'on' : ''}" onclick="gv.pickCrit(${j})">${esc(c.critere)}</button>`).join('');
            }
            const c = curCrit();
            if (c) {
                h += '<label class="gv-lab">État constaté</label>';
                if (c.options) h += c.options.map((o, k) => `<button type="button" class="gv-btn gv-opt gv-opt-${gravityOf(c, o) || 'none'} ${S.opt === o ? 'sel' : ''}" onclick="gv.pickOpt(${k})">${esc(o)}</button>`).join('');
                else h += `<input class="gv-in" placeholder="Décrivez le constat" value="${attr(S.opt || '')}" oninput="gv.setOptText(this.value)">`;
                const needCr = c.options ? isDisorder(c, S.opt) : true;
                if (needCr) h += '<label class="gv-lab">Criticité du désordre</label><div class="gv-cr4-wrap">' + CRITICITES.map(x =>
                    `<button type="button" class="gv-btn gv-cr4 gv-cr4-${x.k} ${S.cr === x.k ? 'sel' : ''}" onclick="gv.pickCr('${x.k}')">${x.l}</button>`).join('') + '</div>';
                if (needCr) h += '<label class="gv-lab">À traiter dans quel délai ? (facultatif)</label><div class="gv-chips">' + DELAIS.map(d =>
                    `<button type="button" class="gv-chip ${S.delai === d.k ? 'on' : ''}" onclick="gv.pickDelai('${d.k}')">${esc(d.l)}</button>`).join('') + '</div>';
                h += lienUI();
                h += '<button type="button" class="gv-btn gv-global" onclick="gv.toGlobal()">🔁 Ce désordre se répète : créer une fiche globale</button><div class="gv-scope-hint">« Enregistrer » crée une fiche spécifique pour ce seul local.</div>';
                h += `<label class="gv-lab">Remarque (facultatif)</label><textarea class="gv-in" placeholder="Description courte" oninput="gv.setNote(this.value)">${esc(S.note)}</textarea>`;
                h += `<button type="button" id="gvSave" class="gv-btn gv-ok" ${S.opt && (!needCr || S.cr) ? '' : 'disabled'} onclick="gv.save()">💾 Enregistrer l'anomalie</button>`;
            }
        }
        return h + '<button type="button" class="gv-link" onclick="gv.cancelAnom()">← Annuler</button>';
    }
    function vSuite() {
        const sv = S.saved;
        let h = '<h2 class="gv-h">✅ Anomalie enregistrée</h2>';
        if (sv) h += `<div class="gv-btn gv-opt-${sv.g || 'none'}" style="min-height:0">${esc(sv.crit)} : ${esc(sv.val)}${sv.cr ? ' · ' + esc(critLabel(sv.cr)) : ''} · ${sv.global ? 'fiche globale' : 'fiche spécifique'}</div>`;
        if (sv && sv.lien) h += '<div class="gv-prep">🔗 ' + esc(sv.lien) + '</div>';
        if (sv && sv.pin) h += '<div class="gv-prep">📍 Épinglée sur le plan à votre position.</div>';
        h += '<button type="button" class="gv-btn gv-ok" onclick="gv.next()">➡️ Passer au local suivant</button>';
        h += '<button type="button" class="gv-btn gv-ko" onclick="gv.another()">➕ Ajouter une autre anomalie ici</button>';
        h += '<button type="button" class="gv-btn gv-dark" onclick="gv.crumb(\'niv\')">🏬 Changer de niveau / étage</button>';
        h += '<button type="button" class="gv-btn" onclick="gv.finish()">📋 Accéder au Bilan & Exports (PDF/Excel)</button>';
        if (S.last && (S.last.type === 'anom' || S.last.type === 'global')) h += '<button type="button" class="gv-link" onclick="gv.undo()">↩️ Annuler cette anomalie</button>';
        return h;
    }
    function thumbs() {
        const box = $('gvThumbs'); if (!box) return;
        S.pend.forEach(id => { const img = document.createElement('img'); img.alt = 'Photo'; box.appendChild(img); getPhotoURL(id).then(u => { if (u) img.src = u; }); });
    }
    function snack(msg) { $('gvSnackMsg').textContent = msg; $('gvSnack').classList.add('show'); clearTimeout(snT); snT = setTimeout(hideSnack, 5000); }
    function hideSnack() { $('gvSnack').classList.remove('show'); }
    function resetAnom() { S.pend = []; S.noPhoto = false; S.cat = S.crit = S.opt = S.cr = null; S.note = ''; S.lien = null; S.lienOpen = false; S.delai = null; }
    function close() { plansBack(); saveDataDebounced(true); hideSnack(); saveData(); renderTree(); $('gvOverlay').classList.remove('open'); document.body.style.overflow = ''; }

    // Les plans (liste, import, renommage, outils, marqueurs) sont le même bloc DOM que l'étape 2 :
    // on le déplace dans la visite guidée puis on le remet, donc mêmes données et mêmes fonctions.
    function plansBack() {
        const panel = $('planPanel'), step2 = $('step-2');
        if (panel && step2 && panel.parentNode !== step2) step2.insertBefore(panel, step2.querySelector('.nav-buttons'));
    }
    let _tapBound = false;
    function plansMount() {
        const panel = $('planPanel'); if (!panel) return;
        $('gvFootHost').appendChild(panel);
        $('gvFoot').classList.remove('edit'); plansBtn();
        if (typeof setPlanTool === 'function') setPlanTool('pan'); // aperçu : on déplace / on zoome seulement
        if (!_tapBound) { // aperçu : pincement = zoom, glissement = déplacement ; un simple TOUCHER (sans bouger) ouvre la modification
            _tapBound = true;
            const wrap = panel.querySelector('.plan-canvas-wrap');
            const isPreview = () => panel.parentNode === $('gvFootHost') && !$('gvFoot').classList.contains('edit') && planTool === 'pan';
            let t0 = null, multi = false;
            wrap.addEventListener('pointerdown', e => {
                if (!isPreview()) return;
                if (t0 && t0.id !== e.pointerId) multi = true;      // 2e doigt : c'est un pincement, pas un toucher
                else if (!t0) { t0 = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now() }; multi = false; }
            });
            wrap.addEventListener('pointermove', e => { if (t0 && t0.id === e.pointerId && Math.hypot(e.clientX - t0.x, e.clientY - t0.y) > 10) multi = true; });
            wrap.addEventListener('pointerup', e => {
                if (!t0 || t0.id !== e.pointerId) return;
                const tap = !multi && Date.now() - t0.t < 500; t0 = null;
                if (tap && isPreview()) gv.plansEdit();
            });
            wrap.addEventListener('pointercancel', () => { t0 = null; });
            $('planEmptyMsg').addEventListener('click', () => { if (isPreview()) gv.plansEdit(); });
        }
        setTimeout(renderPlansUI, 50);
    }
    function plansBtn() {
        const e = $('gvFoot').classList.contains('edit');
        $('gvPlansBtn').innerHTML = e ? '&#10003; Terminé' : '&#9998; Modifier';
    }

    return {
        plansEdit() {
            window.__planKeep = planViewSnapshot();
            const f = $('gvFoot'), edit = f.classList.toggle('edit');
            plansBtn();
            if (!edit) { saveDataDebounced(true); if (typeof setPlanTool === 'function') setPlanTool('pan'); }
            setTimeout(renderPlansUI, 50);
        },
        showPlan() { S.planVisible = !S.planVisible; render(); if (S.planVisible) { try { planResetView(); } catch (e) {} } },
        openAt(nodeId) {
            const node = findNode(nodeId); if (!node) return;
            const lv = levels().find(l => l.id === node.id || (function has(n) { return (n.children || []).some(c => c.id === node.id || has(c)); })(l));
            if (!lv) { showToast('Ce nœud ne correspond pas à un local visitable.', 'error'); return; }
            this.open();
            S.niv = lv.id; S.loc = node.id; S.screen = 'local'; render(true);
        },
        open() {
            if (!currentInspectionId || !structureTree) { showToast('Ouvrez ou créez une visite.', 'error'); return; }
            if (!levels().length) { // pas encore de structure : on la construit d'abord (étape 3)
                goToStep(3); showToast('Créez d\'abord les niveaux et locaux, puis relancez la visite guidée.'); return;
            }
            if (!$('f_etablissement').value) showToast("Astuce : choisissez l'établissement à l'étape 1.");
            const r = restore(), lv = r && r.niv ? findNode(r.niv) : null;
            resetAnom(); S.last = null; S.loc = null; hideSnack();
            if (lv) { S.niv = lv.id; S.loc = nextTodo(lv, lv.id); S.screen = 'local'; } else { S.niv = null; S.screen = 'niveau'; }
            $('gvOverlay').classList.add('open'); document.body.style.overflow = 'hidden';
            plansMount();
            render(true);
        },
        // quit() renvoie true si le parcours a bien été quitté, false si l'agent a annulé
        async quit() {
            if (S.pend.length && !(await uiConfirm('Abandonner la photo en cours ?', { okLabel: 'Abandonner', danger: true }))) return false;
            if (S.pend.length) { deletePhotos(S.pend); resetAnom(); }
            close();
            return true;
        },
        async editStructure() { if (!(await this.quit())) return; goToStep(3); },
        async crumb(w) {
            if (w === 'site') { if (!(await this.quit())) return; goToStep(1); return; }
            if (S.pend.length) { deletePhotos(S.pend); resetAnom(); }
            if (w === 'niv') { S.niv = S.loc = null; persist(); go('niveau'); }
        },
        pickNiv(id) { logAction('passage_niveau', id); S.niv = id; S.loc = nextTodo(findNode(id), id); persist(); go('local'); },
        pickLoc(id) { if (S.loc && S.loc !== id) S.resume = S.loc; S.loc = id; logAction('passage_local', id); saveDataDebounced(false); render(); },
        ras() {
            const node = S.loc && findNode(S.loc); if (!node) return;
            if (nodeOwnGravity(node)) { showToast('Ce local a déjà des anomalies : RAS impossible.', 'error'); return; }
            if (globalFiches.some(g => (g.nodes || []).includes(node.id))) { showToast('Ce local est concerné par une fiche globale : RAS impossible.', 'error'); return; }
            const f = nd(node.id).fields;
            const prev = { visite_ras: f.visite_ras, visite_inaccessible: f.visite_inaccessible, visite_inaccessible_motif: f.visite_inaccessible_motif };
            f.visite_ras = 'oui'; delete f.visite_inaccessible; delete f.visite_inaccessible_motif; logAction('ras', node.id);
            S.last = { type: 'flag', id: node.id, prev };
            refresh(); S.loc = nextTodo(findNode(S.niv), node.id);
            snack(`✅ ${node.label} : RAS enregistré`); render(true);
        },
        async inaccessible() {
            const node = S.loc && findNode(S.loc); if (!node) return;
            if (nodeGravity(node)) { showToast('Ce local a déjà des anomalies enregistrées.', 'error'); return; }
            // 1 tap sur un motif = validé ; champ libre facultatif ; Annuler = on ne marque rien
            const motif = await uiPrompt('Motif (facultatif) :', { chips: ['Local fermé', 'Accès condamné', 'Absence de clé', 'Danger / interdit', 'Emprise chantier', 'Non observable'], placeholder: 'Autre motif…', okLabel: 'Marquer inaccessible', maxLength: 120 });
            if (motif === null) return;
            const f = nd(node.id).fields;
            const prev = { visite_ras: f.visite_ras, visite_inaccessible: f.visite_inaccessible, visite_inaccessible_motif: f.visite_inaccessible_motif };
            delete f.visite_ras; f.visite_inaccessible = 'oui'; f.visite_inaccessible_motif = motif; logAction('inaccessible', node.id, motif);
            S.last = { type: 'flag', id: node.id, prev };
            refresh(); S.loc = nextTodo(findNode(S.niv), node.id);
            snack(`🚫 ${node.label} : marqué inaccessible / non visité`); render(true);
        },
        // Annulation générique : "flag" (RAS / inaccessible) restaure les 3 champs mémorisés ;
        // "anom" (anomalie du formulaire guidé) restaure la valeur du critère, l'observation
        // texte, et supprime les photos ajoutées lors de cet enregistrement.
        undo() {
            const l = S.last; if (!l) return; S.last = null; hideSnack();
            logAction('annulation', l.id, l.type === 'flag' ? 'RAS / inaccessible' : (l.type === 'global' ? 'fiche globale' : 'anomalie'));
            if (l.type === 'global') { removeGlobalFiche(l.gfId, true); refresh(); S.loc = l.id; if (S.screen === 'local' || S.screen === 'niveau') render(true); return; }
            const d = nodeData[l.id];
            if (d) {
                if (l.type === 'flag') {
                    Object.entries(l.prev).forEach(([k, v]) => { if (v === undefined) delete d.fields[k]; else d.fields[k] = v; });
                } else if (l.type === 'anom') {
                    if (l.prevVal === undefined) delete d.fields[l.field]; else d.fields[l.field] = l.prevVal;
                    if (l.crField) { if (l.prevCr === undefined) delete d.fields[l.crField]; else d.fields[l.crField] = l.prevCr; }
                    if (l.delaiField) { if (l.prevDelai === undefined) delete d.fields[l.delaiField]; else d.fields[l.delaiField] = l.prevDelai; }
                    if (l.lienField) { if (l.prevLien === undefined) delete d.fields[l.lienField]; else d.fields[l.lienField] = l.prevLien; }
                    if (l.prevObs === undefined) delete d.fields.obs_node; else d.fields.obs_node = l.prevObs;
                    if (l.addedPhotos && l.addedPhotos.length) {
                        d.photos = (d.photos || []).filter(id => !l.addedPhotos.includes(id));
                        deletePhotos(l.addedPhotos);
                    }
                }
            }
            refresh(); S.loc = l.id; if (S.screen === 'local') render(true);
        },
        anom() { if (!S.loc) return; resetAnom(); go('anom'); },
        async photo(input) {
            const files = Array.from(input.files); input.value = '';
            const res = await Promise.all(files.map(f => storePhotoFile(f))); // compressions en parallèle
            res.forEach(r => { if (r) { S.pend.push(r.id); logAction('photo', S.loc); } });
            render();
        },
        // Depuis l'écran du local : l'appareil photo s'ouvre tout de suite, puis on arrive sur l'anomalie avec la photo déjà jointe.
        async quickPhoto(input) {
            if (!S.loc) { input.value = ''; showToast('Touchez d\'abord le local.', 'error'); return; }
            resetAnom(); S.screen = 'anom';
            await gv.photo(input);
        },
        // Ajout rapide d'un local oublié : 1 toucher sur un nom courant (ou un nom libre) ; créé dans le niveau courant et sélectionné.
        async addRoom() {
            const lv = S.niv && findNode(S.niv); if (!lv) return;
            const name = await uiPrompt('Nom du local (facultatif) :', { chips: ['Circulation horizontale', 'Local technique', 'Sanitaires', 'Bureau', 'Stockage'], placeholder: 'Autre nom…', okLabel: 'Ajouter', maxLength: 60 });
            if (name === null) return;
            addNode(lv.id, 'zone', 'Local');
            const r = lv.children[lv.children.length - 1];
            const wanted = String(name).trim();
            if (wanted) { const n = (lv.children || []).filter(c => c !== r && (c.label === wanted || c.label.startsWith(wanted + ' '))).length; r.label = n ? wanted + ' ' + (n + 1) : wanted; }
            refresh(); S.loc = r.id; logAction('passage_local', r.id);
            snack('🚪 ' + r.label + ' ajouté : évaluez-le ci-dessous');
            render(true);
        },
        addStair() {
            const lv = S.niv && findNode(S.niv); if (!lv) return;
            addNode(lv.id, 'escalier', 'Circulation verticale');
            const st = lv.children[lv.children.length - 1];
            S.loc = st.id; logAction('passage_local', st.id);
            snack("🪜 " + st.label + ' ajoutée : évaluez-la ci-dessous');
            render(true);
        },
        noPhoto() { S.noPhoto = true; render(); },
        cancelAnom() { if (S.pend.length) deletePhotos(S.pend); resetAnom(); go('local'); },
        pickCat(i) { S.cat = i; S.crit = S.opt = S.cr = null; render(); },
        pickCrit(j) { S.crit = j; S.opt = S.cr = null; render(); },
        pickOpt(k) { S.opt = curCrit().options[k]; if (!isDisorder(curCrit(), S.opt)) S.cr = null; render(); },
        pickCr(k) { S.cr = k; render(); },
        dropPend(pid) { S.pend = S.pend.filter(x => x !== pid); },
        // Fiche globale directe (sans passer par une anomalie) : même fenêtre que le formulaire classique.
        global() {
            S.last = null; hideSnack();
            openGlobalFiche({ onSaved: rec => {
                S.last = { type: 'global', id: S.loc, gfId: rec.id };
                refresh(); snack('🔁 Fiche globale enregistrée (' + vtbCountLabel(rec.nodes.length, 'élément', 'éléments') + ')'); render();
            } });
        },
        toGlobal() {
            const c = curCrit();
            if (!c || !S.opt) { showToast('Choisissez d’abord le critère et l’état constaté.', 'error'); return; }
            if (!isDisorder(c, S.opt)) { showToast('L’état choisi n’est pas un désordre.', 'error'); return; }
            if (!S.cr) { showToast('Choisissez d’abord la criticité.', 'error'); return; }
            const cat = (groups()[S.cat] || {}).cat || '', loc = S.loc, cr = S.cr, val = S.opt;
            openGlobalFiche({ objet: cat, critName: c.name, valeur: val, crit: cr, nodes: [loc], note: S.note, photos: S.pend.slice(), fromGv: true,
                onSaved: rec => {
                    S.saved = { crit: c.critere, val, g: rec.gravity, cr, global: true };
                    S.last = { type: 'global', id: loc, gfId: rec.id };
                    resetAnom(); refresh(); go('suite');
                } });
        },
        pickDelai(k) { S.delai = S.delai === k ? null : k; render(); },
        openLien() { S.lienOpen = true; render(); },
        closeLien() { S.lienOpen = false; render(); },
        pickLien(i) { const d = (S.lienList || [])[i]; if (!d) return; S.lien = { n: d.node, f: d.field, r: 'cause' }; S.lienOpen = false; render(); },
        setRel(k) { if (S.lien && LIEN_REL[k]) { S.lien.r = k; render(); } },
        clearLien() { S.lien = null; render(); },
        setOptText(v) { S.opt = v.trim() || null; const b = $('gvSave'); if (b) b.disabled = !(S.opt && S.cr); },
        setNote(v) { S.note = v; },
        save() {
            const c = curCrit(); if (!c || !S.opt) return;
            const d = nd(S.loc);
            const prevVal = d.fields[c.name], prevObs = d.fields.obs_node, addedPhotos = S.pend.slice();
            const prevCr = d.fields[critKey(c.name)], prevLien = d.fields[lienKey(c.name)], prevDelai = d.fields[c.name + '__delai'];
            d.fields[c.name] = S.opt; delete d.fields.visite_ras; delete d.fields.visite_inaccessible; delete d.fields.visite_inaccessible_motif;
            if (S.cr && (c.options ? isDisorder(c, S.opt) : true)) d.fields[critKey(c.name)] = S.cr; else delete d.fields[critKey(c.name)];
            if (c.options ? isDisorder(c, S.opt) : true) { if (S.delai) d.fields[c.name + '__delai'] = S.delai; } else delete d.fields[c.name + '__delai'];
            if (S.lien && !(S.lien.n === S.loc && S.lien.f === c.name) && lienTarget(S.lien)) d.fields[lienKey(c.name)] = JSON.stringify(S.lien); // lien vers un autre désordre
            // Photos -> liste « Photos » de la fiche du local (nodeData[id].photos)
            if (S.pend.length) d.photos = (d.photos || []).concat(S.pend);
            const line = '• ' + c.critere + ' : ' + S.opt + (S.note.trim() ? ' — ' + S.note.trim() : '') + (S.cr ? ' [' + critLabel(S.cr) + ']' : '');
            d.fields.obs_node = (d.fields.obs_node ? d.fields.obs_node + '\n' : '') + line;
            S.saved = { crit: c.critere, val: S.opt, g: c.options ? gravityOf(c, S.opt) : 'orange', cr: S.cr, lien: lienTexts(S.loc, c.name).join(' ; ') };
            logAction('anomalie', S.loc, c.critere + ' : ' + S.opt + (S.cr ? ' (' + critLabel(S.cr) + ')' : ''));
            try { S.saved.pin = trkPlaceAnomaly(S.loc, c.name); } catch (e) { /* épingle facultative */ }
            S.last = { type: 'anom', id: S.loc, field: c.name, prevVal, prevObs, addedPhotos, prevCr, crField: critKey(c.name), prevLien, lienField: lienKey(c.name), prevDelai, delaiField: c.name + '__delai' };
            resetAnom(); refresh(); go('suite');
        },
        next() { S.loc = nextTodo(findNode(S.niv), S.loc); go('local'); },
        another() { resetAnom(); go('anom'); },
        finish() { close(); goToStep(4); }
    };
})();
    


// Protection contre un retour navigateur qui ferait quitter la visite ou l'application.
(function(){
 if(window.__vtbBackGuard)return; window.__vtbBackGuard=true;
 history.replaceState({vtb:'root'},''); history.pushState({vtb:'stay'},'');
 window.addEventListener('popstate',function(){
  const overlay=document.getElementById('gvOverlay');
  if(overlay && overlay.classList.contains('open')){
   history.pushState({vtb:'stay'},'');
   if(typeof uiConfirm==='function') uiConfirm('Quitter la visite guidée ?', {okLabel:'Quitter'}).then(ok=>{if(ok && window.gv && typeof gv.quit==='function')gv.quit();});
   return;
  }
  if(typeof currentStep!=='undefined' && currentStep>1){prevStep();}
  history.pushState({vtb:'stay'},'');
 });
})();
