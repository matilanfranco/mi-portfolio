// Service worker de la app instalada.
// La página y sus archivos se piden primero a la red (así cada deploy llega enseguida) y se guarda una copia;
// sin conexión se usa la última copia. Las APIs de precios, Firebase y las fuentes van siempre directo a la red.
var CACHE="mi-portfolio-v1";
var SHELL=["/","/manifest.webmanifest","/icons/icon-192.png","/icons/icon-512.png"];

self.addEventListener("install",function(e){
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(SHELL);}));
});

self.addEventListener("activate",function(e){
  e.waitUntil(caches.keys().then(function(ks){
    return Promise.all(ks.filter(function(k){return k!==CACHE;}).map(function(k){return caches.delete(k);}));
  }).then(function(){return self.clients.claim();}));
});

self.addEventListener("fetch",function(e){
  var r=e.request;
  if(r.method!=="GET"||new URL(r.url).origin!==self.location.origin)return;
  e.respondWith(fetch(r).then(function(res){
    if(res.ok){var copy=res.clone();caches.open(CACHE).then(function(c){c.put(r,copy);});}
    return res;
  }).catch(function(){
    return caches.match(r).then(function(m){return m||(r.mode==="navigate"?caches.match("/"):Response.error());});
  }));
});
