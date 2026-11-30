@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 goto node_missing
node -e "process.exit(Number(process.versions.node.split('.')[0]) < 24 ? 1 : 0)"
if errorlevel 1 goto node_missing
where docker >nul 2>&1
if errorlevel 1 goto docker_missing
echo Follow Leadz CRM: iniciando a previa local no PostgreSQL.
node deploy\local-postgres.mjs up --open
if errorlevel 1 goto failed
exit /b 0
:node_missing
echo Instale o Node.js 24 ou superior e abra este arquivo novamente.
pause
exit /b 1
:docker_missing
echo Instale e inicie o Docker Desktop com Docker Compose, depois abra este arquivo novamente.
pause
exit /b 1
:failed
echo Verifique a mensagem de erro acima.
pause
exit /b 1
