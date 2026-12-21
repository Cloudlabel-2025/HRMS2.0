// Defense in depth if the Android activity is ever launched outside its disabled
// manifest configuration. Do not unlock SQLite, authenticate or render HRMS.
import './disabled.css';
const root = document.getElementById('root');
root.replaceChildren();
const title = document.createElement('h1');title.textContent = 'Mobile application disabled';
const message = document.createElement('p');message.textContent = 'Use the HRMS Windows EXE application. Contact your administrator for the installer.';
root.append(title,message);
