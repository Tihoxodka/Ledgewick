/** The large view of a picture from the talk. */
const picture = await window.chatApi.picture(location.hash.slice(1));
if (picture) document.querySelector('img')!.src = picture;

export {};
