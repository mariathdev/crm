@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 goto node_missing
node -e "process.exit(Number(process.versions.node.split('.')[0]) < 24 ? 1 : 0)"
if errorlevel 1 goto node_missing
if exist "node_modules\.crm-deps-180" if exist "node_modules\baileys\package.json" if exist "node_modules\qrcode\package.json" if exist "node_modules\mammoth\package.json" if exist "node_modules\pdfjs-dist\package.json" if exist "node_modules\imapflow\package.json" if exist "node_modules\mailparser\package.json" if exist "node_modules\nodemailer\package.json" if exist "node_modules\pdfkit\package.json" goto run
call npm ci
if errorlevel 1 goto failed
type nul > "node_modules\.crm-deps-180"
:run
echo Follow Leadz CRM: o navegador abrira na tela de acesso.
echo No primeiro acesso, use o link abaixo para criar sua senha.
echo Mantenha esta janela aberta enquanto usar o CRM.
call npm start
if errorlevel 1 goto failed
exit /b 0
:node_missing
echo Instale o Node.js 24 ou superior e abra este arquivo novamente.
pause
exit /b 1
:failed
echo Verifique a mensagem de erro acima.
pause
exit /b 1
