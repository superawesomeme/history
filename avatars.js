/* ==========================================================================
   THE BEST IS HISTORY — Shared Vector Avatar Registry (avatars.js)
   Provides 16 bold cartoon animal avatars and safe DOM helpers.
   ========================================================================== */

'use strict';

window.BIH_AVATARS = [
  { id: 'beaver', name: 'Crimson Beaver', src: 'avatars/beaver.svg' },
  { id: 'cyan-cat', name: 'Blue Fluffy Cat', src: 'avatars/cyan-cat.svg' },
  { id: 'ostrich', name: 'Blue Ostrich', src: 'avatars/ostrich.svg' },
  { id: 'magenta-cat', name: 'Berry Cat', src: 'avatars/magenta-cat.svg' },
  { id: 'coral-cat', name: 'Coral Cat', src: 'avatars/coral-cat.svg' },
  { id: 'bull', name: 'Blue Bull', src: 'avatars/bull.svg' },
  { id: 'salmon-cat', name: 'Salmon Cat', src: 'avatars/salmon-cat.svg' },
  { id: 'penguin', name: 'Happy Penguin', src: 'avatars/penguin.svg' },
  { id: 'panda', name: 'Yellow Panda', src: 'avatars/panda.svg' },
  { id: 'hippo', name: 'Cheeky Hippo', src: 'avatars/hippo.svg' },
  { id: 'squirrel', name: 'Red-Nose Squirrel', src: 'avatars/squirrel.svg' },
  { id: 'orangutan', name: 'Burgundy Ape', src: 'avatars/orangutan.svg' },
  { id: 'fox', name: 'Golden Fox', src: 'avatars/fox.svg' },
  { id: 'snake', name: 'Lime Snake', src: 'avatars/snake.svg' },
  { id: 'tiger', name: 'Tiger Cub', src: 'avatars/tiger.svg' },
  { id: 'sheep', name: 'Blue-Wool Sheep', src: 'avatars/sheep.svg' },
];

window.isValidAvatarId = function isValidAvatarId(id) {
  return typeof id === 'string' && window.BIH_AVATARS.some((av) => av.id === id);
};

window.getAvatarById = function getAvatarById(id) {
  return window.BIH_AVATARS.find((av) => av.id === id) || window.BIH_AVATARS[0];
};

window.getDefaultAvatarId = function getDefaultAvatarId(index) {
  const safeIdx = Math.abs(Math.floor(Number(index) || 0));
  return window.BIH_AVATARS[safeIdx % window.BIH_AVATARS.length].id;
};

window.getRandomAvatarId = function getRandomAvatarId() {
  return window.BIH_AVATARS[Math.floor(Math.random() * window.BIH_AVATARS.length)].id;
};

window.createAvatarBadge = function createAvatarBadge(avatarId, sizeClass = 'md') {
  const av = window.getAvatarById(avatarId);
  const wrap = document.createElement('span');
  wrap.className = `player-avatar player-avatar--${sizeClass}`;
  wrap.title = av.name;

  const img = document.createElement('img');
  img.className = 'player-avatar-img';
  img.src = av.src;
  img.alt = '';
  img.decoding = 'async';
  img.draggable = false;
  wrap.appendChild(img);

  return wrap;
};
