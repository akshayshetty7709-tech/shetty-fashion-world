pipeline {
    agent any

    environment {
        SONAR_PROJECT_KEY  = 'shetty-fashion-world'
        SONAR_PROJECT_NAME = 'shetty-fashion-world'
        HARBOR             = '13.206.82.243/shetty-fashion-world'   // Harbor project must exist
        TAG                = "${env.BUILD_NUMBER}"                  // unique tag per build; 'latest' is also pushed
        DEPLOY_HOST        = 'ubuntu@13.206.82.243'
        DEPLOY_DIR         = '/home/ubuntu/'
        SERVICES           = 'api-gateway user-service product-service cart-service order-service payment-service'
    }

    stages {
        stage('Checkout for Sonar Scan') {
            steps {
                sshagent(['backend-sample-key']) {
                    sh '''
                      rm -rf sonar-src
                      GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no" \
                      git clone -b main https://github.com/akshayshetty7709-tech/shetty-fashion-world.git sonar-src
                    '''
                }
            }
        }

        stage('SonarQube Analysis') {
            steps {
                dir('sonar-src') {
                    script {
                        def scannerHome = tool 'SonarScanner'
                        withSonarQubeEnv('SonarQube') {
                            sh """
                              ${scannerHome}/bin/sonar-scanner \
                                -Dsonar.projectKey=${SONAR_PROJECT_KEY} \
                                -Dsonar.projectName='${SONAR_PROJECT_NAME}' \
                                -Dsonar.sources=. \
                                -Dsonar.exclusions=**/node_modules/**,**/dist/**,**/build/**,**/*.spec.*,**/*.test.*
                            """
                        }
                    }
                }
            }
        }

        stage('Quality Gate') {
            steps {
                // Needs a SonarQube webhook: <JENKINS_URL>/sonarqube-webhook/
                timeout(time: 5, unit: 'MINUTES') {
                    waitForQualityGate abortPipeline: true
                }
            }
        }

       stage('Add Environment File') {
            steps {
                sshagent(['backend-sample-key']) {
                    withCredentials([
                        file(credentialsId: 'sfw-env', variable: 'ENV_FILE')
                    ]) {
                        sh '''
                            scp -o StrictHostKeyChecking=no "$ENV_FILE" $DEPLOY_HOST:$DEPLOY_DIR/.env
                            ssh -o StrictHostKeyChecking=no $DEPLOY_HOST "chmod 600 $DEPLOY_DIR/.env"
                        '''
                    }
                }
            }
        }

        stage('Deploy and Push Images to Harbor') {
            steps {
                withCredentials([usernamePassword(
                    credentialsId: 'harbor-creds',
                    usernameVariable: 'H_USER',
                    passwordVariable: 'H_PASS'
                )]) {
                    sshagent(['backend-sample-key']) {
                        sh '''
                          echo "$H_PASS" | ssh -o StrictHostKeyChecking=no $DEPLOY_HOST \
                            "docker login 13.206.82.243 -u $H_USER --password-stdin"

                          ssh -o StrictHostKeyChecking=no $DEPLOY_HOST "
                          set -e
                          rm -rf shetty-fashion-world                                                                                                                            
                          git clone -b main git@github.com:akshayshetty7709-tech/shetty-fashion-world.git
                          cd shetty-fashion-world
                          cp $DEPLOY_DIR/.env .env
                          docker compose down --remove-orphans || true
                          docker compose up -d --build
  
                          for svc in $SERVICES; do
                              IMG=\\$(docker compose images -q \\$svc | head -n1)
                              docker tag \\$IMG $HARBOR/\\$svc:$TAG
                              docker tag \\$IMG $HARBOR/\\$svc:latest
                              docker push $HARBOR/\\$svc:$TAG
                              docker push $HARBOR/\\$svc:latest
                            done
                          "
                        '''
                    }
                }
            }
        }

        stage('Smoke Test') {
            steps {
                sshagent(['backend-sample-key']) {
                    // waits up to ~1 minute for the gateway to report every service healthy
                    sh '''
                      ssh -o StrictHostKeyChecking=no $DEPLOY_HOST 'for i in $(seq 1 12); do curl -fsS http://localhost:3000/health/all && exit 0; sleep 5; done; exit 1'
                    '''
                }
            }
        }
}
        post {
           always {
               sh 'rm -rf sonar-src || true'
        }
    }
}
   
