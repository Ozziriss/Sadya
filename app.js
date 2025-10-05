const socket = io();
const usernameEl = document.getElementById('username');
const roomEl = document.getElementById('room');
const joinBtn = document.getElementById('joinBtn');
const listBtn = document.getElementById('listBtn');
const joinSection = document.getElementById('joinSection');
const chatSection = document.getElementById('chatSection');
const messagesEl = document.getElementById('messages');
const roomTitle = document.getElementById('roomTitle');
const msgForm = document.getElementById('msgForm');
const msgInput = document.getElementById('msgInput');
const leaveBtn = document.getElementById('leaveBtn');
const avatarsDiv = document.getElementById('avatars');
const privateChk = document.getElementById('privateChk');
const passwordEl = document.getElementById('password');
const roomsListDiv = document.getElementById('roomsList');
const usersList = document.getElementById('usersList');
const creatorControls = document.getElementById('creatorControls');
const creatorMax = document.getElementById('creatorMax');
const creatorMaxInput = document.getElementById('maxUsers');
const soundToggle = document.getElementById('soundToggle');

const sndJoin = document.getElementById('sndJoin');
const sndLeave = document.getElementById('sndLeave');
const sndMsg = document.getElementById('sndMsg');

const AVATARS = [
  'avatars/av1.svg','avatars/av2.svg','avatars/av3.svg',
  'avatars/av4.svg','avatars/av5.svg','avatars/av6.svg'
];

let selectedAvatar = AVATARS[0];
let currentRoom = null;
let currentUser = null;
let currentUserId = null;
let isCreator = false;
let activeVote = null;

function playSound(el){ if (soundToggle.checked) { try { el.currentTime = 0; el.play(); } catch(e){} } }

// render avatars
AVATARS.forEach(a=>{
  const d = document.createElement('div');
  d.className = 'avatar';
  d.innerHTML = `<img src="${a}" alt="" width="56" height="56">`;
  d.onclick = ()=>{
    document.querySelectorAll('.avatar').forEach(n=>n.classList.remove('selected'));
    d.classList.add('selected');
    selectedAvatar = a;
  };
  avatarsDiv.appendChild(d);
});
document.querySelectorAll('.avatar')[0].classList.add('selected');

privateChk.onchange = ()=>{ passwordEl.style.display = privateChk.checked ? 'block' : 'none'; };

joinBtn.onclick = ()=>{
  const username = (usernameEl.value || ('Guest'+Math.floor(Math.random()*9000))).slice(0,32);
  const room = (roomEl.value || 'General').slice(0,64);
  const makePrivate = !!privateChk.checked;
  const password = passwordEl.value || null;
  const maxUsers = creatorMaxInput.value ? parseInt(creatorMaxInput.value) : undefined;

  currentRoom = room;
  currentUser = username;

  socket.emit('createOrJoin', { username, avatar: selectedAvatar, room, makePrivate, password, maxUsers });

  // UI switch (will be confirmed on server)
  joinSection.style.display = 'none';
  chatSection.style.display = 'block';
  roomTitle.textContent = room;
  messagesEl.innerHTML = '';
};

listBtn.onclick = async ()=>{
  try {
    const res = await fetch('/rooms');
    const data = await res.json();
    roomsListDiv.innerHTML = data.rooms.length ? data.rooms.map(r=>`<div style="display:flex;gap:8px;align-items:center"><strong>${r.name}</strong> <small style="color:#666">(${r.count})</small> <button class="joinRoomBtn" data-room="${r.name}">Join</button></div>`).join('') : '<em>No active rooms</em>';
    document.querySelectorAll('.joinRoomBtn').forEach(b=>b.onclick = ()=>{ roomEl.value = b.dataset.room; });
  } catch (e) { roomsListDiv.textContent = 'Failed to list rooms.'; }
};

socket.on('joinError', (err)=>{
  alert(err.message || 'Failed to join room');
  joinSection.style.display = 'block';
  chatSection.style.display = 'none';
});

socket.on('roomJoined', ({room, messages, maxUsers, private})=>{
  // set values
  currentRoom = room;
  messages.forEach(addMessage);
  creatorMax.value = maxUsers || 50;
  playSound(sndJoin);
});

socket.on('message', (m)=>{
  addMessage(m);
  if (!m.system) playSound(sndMsg);
});

socket.on('users', (arr)=>{
  usersList.innerHTML = '';
  arr.forEach(u=>{
    const div = document.createElement('div');
    div.className = 'userRow';
    div.innerHTML = `<img src="${u.avatar}" width="36" height="36" style="border-radius:50%"><strong style="margin-right:8px">${u.username}</strong> ${u.admin?'<small>(creator)</small>':''}`;
    // actions
    const actions = document.createElement('div');
    actions.style.marginLeft = 'auto';
    if (u.username !== currentUser) {
      const voteBtn = document.createElement('button');
      voteBtn.textContent = 'Vote to Kick';
      voteBtn.onclick = ()=> startVote(u.id);
      actions.appendChild(voteBtn);
    }
    usersList.appendChild(div);
    div.appendChild(actions);
  });
});

socket.on('maxUsersChanged', ({ maxUsers })=>{
  creatorMax.value = maxUsers;
  alert('Max users changed to ' + maxUsers);
});

socket.on('actionError', (err)=>{ alert(err.message || 'Action failed'); });

socket.on('voteStarted', ({ targetId, endsAt, targetName })=>{
  activeVote = { targetId, endsAt, targetName };
  addMessage({ id: 'sys-'+Date.now(), user: 'System', avatar:null, text: `Vote started against ${targetName}. Voting ends in 60s.`, ts: Date.now(), system: true });
  // show simple prompt (users vote via confirm for brevity)
  setTimeout(()=>{ if (activeVote && activeVote.targetId===targetId) { activeVote = null; } }, endsAt - Date.now());
});

socket.on('voteUpdate', ({ targetId, yes, no })=>{
  addMessage({ id: 'sys-'+Date.now(), user: 'System', avatar:null, text: `Votes for target: yes=${yes}, no=${no}`, ts: Date.now(), system: true });
});

socket.on('kicked', ({ reason })=>{
  alert('You were kicked from the room ('+reason+'). You will be returned to the join screen.');
  leaveRoomUI();
});

socket.on('sndToggle', (state)=>{ if (!state) { soundToggle.checked=false; } });

msgForm.addEventListener('submit', (e)=>{
  e.preventDefault();
  const txt = msgInput.value.trim();
  if (!txt) return;
  socket.emit('sendMessage', txt);
  msgInput.value = '';
});

leaveBtn.onclick = ()=>{
  socket.emit('leaveRoom');
  leaveRoomUI();
};

creatorMax.addEventListener('change', ()=>{
  if (!currentRoom) return;
  const v = parseInt(creatorMax.value);
  socket.emit('setMaxUsers', { room: currentRoom, max: v });
});

function startVote(targetId){
  if (!confirm('Start a vote to kick this user?')) return;
  socket.emit('startVote', { targetId });
  // quick poll prompt for user's vote
  setTimeout(()=>{
    if (!activeVote) return;
    const choice = confirm('Vote YES to kick. Press OK for YES, Cancel for NO.') ? 'yes' : 'no';
    socket.emit('vote', { targetId, choice });
  }, 500);
}

function addMessage(m){
  const div = document.createElement('div');
  div.className = 'msg' + ((m.user===currentUser)?' own':'');
  const time = new Date(m.ts||Date.now());
  const timestr = time.toLocaleTimeString();
  const avatarHtml = m.avatar ? `<img src="${m.avatar}" width="40" height="40" style="border-radius:50%">` : '<div style="width:40px;height:40px;border-radius:50%;background:#eee"></div>';
  const userHtml = m.system ? `<em>${m.text}</em>` : `<strong>${escapeHtml(m.user)}</strong> <div class="meta">${timestr}</div><div>${escapeHtml(m.text)}</div>`;
  div.innerHTML = `<div style="margin-right:8px">${avatarHtml}</div><div>${userHtml}</div>`;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function leaveRoomUI(){
  joinSection.style.display = 'block';
  chatSection.style.display = 'none';
  messagesEl.innerHTML = '';
  usersList.innerHTML = '';
  currentRoom = null; currentUser = null;
}

function escapeHtml(s){ return String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'); }
